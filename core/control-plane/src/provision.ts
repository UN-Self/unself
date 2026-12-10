// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块专属库开通与回收（issue #422，docs/modules.md §4.2「自托管形态」）。
 *
 * 自托管形态下 core 用自己那个 PostgreSQL 库承载模块数据，每个模块一套专属资源：
 * - schema `<module_id>`——数据面隔离边界；
 * - 角色 `unself_<module_id>`——LOGIN、随机密码、专属 schema 的 USAGE/CREATE、库的
 *   CONNECT，角色级 `search_path` 指向专属 schema；
 * - DSN `postgres://unself_<id>:<pw>@<host>:<port>/<db>` 由 workbench 经 connect-manifest
 *   下发并落 `module_registry.db_dsn`。
 *
 * 幂等（重试收敛，契约要求「角色建了 schema 没建要能重跑补齐」）：
 * - `CREATE SCHEMA IF NOT EXISTS`；
 * - 建角色前先查 `pg_roles`，不存在才建；并发双击造成的 `42710 duplicate_object` 视作
 *   已建（另一路刚建好）——两路都继续把授权补齐，收敛到同一状态；
 * - `GRANT` / `ALTER ROLE … SET search_path` 本身幂等，每次重跑都执行一遍。
 * 密码收敛：库里存的 DSN 是**真相源**——密码从存量 DSN 取回，且每次握手都按它重设一次
 * 角色密码（`ALTER ROLE … PASSWORD`）。这一句是唯一的自愈点：半途失败、角色在但 DSN 丢了、
 * 并发首建两路各生成一个密码撞车——下一次握手都会把角色密码拉回 DSN 里的那个值。
 * 新建时 DSN 还没有，才现生成密码。host/port/db 一律按当前连接串现拼，库里搬家后
 * 重连即换新地址。
 *
 * 明文纪律（#422 契约）：密码只出现在 core 库与本模块返回的 DSN 里；此模块不写日志，
 * 抛出的错误先去密码再上抛（SQL 报错会把整条带字面量的语句塞进 message / detail）。
 * 引用标识符一律用 `quoteIdent` 双引号包裹，且只接受形状合法的模块 id（拼不进额外语句）。
 *
 * 装配位置：Node 运行体 PG 后端在 `openNodeDatabase` 里造一个实例，作为可选 binding
 * `MODULE_DB_PROVISIONER` 注入（CF D1 形态与 sqlite 后端不注入 = 本能力关闭）。
 */
import type { PgQueryable } from './pg';

/** 专属角色名前缀（`unself_<module_id>`；#422 资源命名定案）。 */
export const MODULE_ROLE_PREFIX = 'unself_';

/** 模块 id 形状（与 contracts 的 `^[a-z][a-z0-9-]+$` 同族：小写起头，小写/数字/连字符）。 */
const MODULE_ID_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;

/** DSN 缺省端口（连接串未写端口时用）。 */
const DEFAULT_PG_PORT = '5432';

/** 随机密码字节数（hex 编码后 48 字符；hex 无引号/反斜杠，落进 DDL 字面量安全）。 */
const PASSWORD_BYTES = 24;

/** 开通/回收面（workbench 只认这个接口；单测注入 fake，不连真库）。 */
export interface ModuleDbProvisioner {
  /**
   * 幂等开通专属 schema + 角色，返回可下发的 DSN。
   * `existingDsn` 是库里已存的那条（首次为 null）：有则复用其密码，不重建角色。
   */
  provision(moduleId: string, existingDsn: string | null): Promise<string>;
  /** 幂等回收：先 `DROP SCHEMA … CASCADE` 再 `DROP ROLE`（顺序是契约）。 */
  deprovision(moduleId: string): Promise<void>;
}

/** DSN 拼装用的连接目标（从 core 自己的连接串里取，模块与 core 同网见 §4.2）。 */
export interface PgConnectionTarget {
  host: string;
  port: string;
  database: string;
}

export interface PgModuleDbProvisionerOptions {
  /** core 自己的连接串（`postgres://…`）；host/port/db 由它推出，模块侧同网直连。 */
  connectionString: string;
  /** 密码源（缺省 24 字节随机 hex）；单测注入固定值，断言 DSN 形状不靠运气。 */
  generatePassword?: () => string;
}

/** 专属 schema 名 = 模块 id（#422 定案）。 */
export function moduleSchemaName(moduleId: string): string {
  assertModuleId(moduleId);
  return moduleId;
}

/** 专属角色名 = `unself_<module_id>`（#422 定案）。 */
export function moduleRoleName(moduleId: string): string {
  assertModuleId(moduleId);
  return `${MODULE_ROLE_PREFIX}${moduleId}`;
}

/** 模块 id 形状守卫：不合法直接抛（不进 SQL，也不做猜测性转义）。 */
export function assertModuleId(moduleId: string): void {
  if (!MODULE_ID_PATTERN.test(moduleId)) {
    throw new Error(`模块 id「${moduleId}」不能用作专属 schema 名（需匹配 ${MODULE_ID_PATTERN.source}）`);
  }
}

/** 随机密码（hex：无引号/反斜杠，DDL 字面量与 DSN 都不需转义）。 */
export function generateModuleRolePassword(bytes: number = PASSWORD_BYTES): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** 连接串 → 模块可用地址（host/port/db）；非 URL 形态的 libpq 串直接拒（不猜）。 */
export function parsePgConnectionTarget(connectionString: string): PgConnectionTarget {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('core 的 PostgreSQL 连接串不是 URL 形态（需 postgres://…），无法推出模块可用地址');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`core 的连接串协议是「${parsed.protocol}」，不是 PostgreSQL`);
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  return {
    // URL.hostname 对 IPv6 字面量带方括号，拼 DSN 时原样保留（由 buildModuleDsn 处理）。
    host: parsed.hostname,
    port: parsed.port || DEFAULT_PG_PORT,
    database: database || 'postgres',
  };
}

/** 拼 DSN（`postgres://<角色>:<密码>@<host>:<port>/<db>`，凭证走 URL 编码）。 */
export function buildModuleDsn(target: PgConnectionTarget, role: string, password: string): string {
  return `postgres://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${target.host}:${target.port}/${encodeURIComponent(target.database)}`;
}

/** 从存量 DSN 里取回角色密码（取不到 = null，由调用方决定新建或重设）。 */
export function passwordFromDsn(dsn: string | null): string | null {
  if (!dsn) return null;
  try {
    const password = new URL(dsn).password;
    return password ? decodeURIComponent(password) : null;
  } catch {
    return null;
  }
}

/** 标识符引用（双引号 + 内部引号翻倍；形状合法的 id 走不到翻倍分支，留作兜底）。 */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** 字面量引用（密码只由 generatePassword 产出，形状合法；留兜底翻倍）。 */
function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** 去掉错误文案里的密码（SQL 语法/权限报错会把带字面量的语句带进 message 与 detail）。 */
export function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

/** 错误 → 一行文案（含 pg 的 detail / hint，便于排障；调用方再去密码）。 */
function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const extra = error as Error & { detail?: unknown; hint?: unknown };
  const parts = [error.message];
  if (typeof extra.detail === 'string' && extra.detail) parts.push(`detail: ${extra.detail}`);
  if (typeof extra.hint === 'string' && extra.hint) parts.push(`hint: ${extra.hint}`);
  return parts.join('；');
}

/** 并发首建撞车：另一路刚把角色建好（PG 唯一性错误码 42710）。 */
function isDuplicateObject(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '42710';
}

/**
 * PostgreSQL 实现：`PgQueryable`（Pool）上跑开通/回收，不新开连接、不碰连接池生命周期。
 * 每条语句独立提交——每步自身幂等，半途失败重跑就补齐，不需要包事务（`CREATE ROLE`
 * 与 `GRANT` 混在一起回滚也换不来更强的一致性）。
 */
export class PgModuleDbProvisioner implements ModuleDbProvisioner {
  private readonly target: PgConnectionTarget;
  private readonly generatePassword: () => string;

  constructor(
    private readonly db: PgQueryable,
    options: PgModuleDbProvisionerOptions,
  ) {
    this.target = parsePgConnectionTarget(options.connectionString);
    this.generatePassword = options.generatePassword ?? (() => generateModuleRolePassword());
  }

  async provision(moduleId: string, existingDsn: string | null): Promise<string> {
    const schema = moduleSchemaName(moduleId);
    const role = moduleRoleName(moduleId);
    const reused = passwordFromDsn(existingDsn);
    const password = reused ?? this.generatePassword();
    try {
      // 顺序即「可重跑补齐」的顺序：schema 先落地，角色后建，最后补齐授权与 search_path。
      await this.db.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
      await this.ensureRole(role, password);
      // 存量 DSN 是真相源：每次握手按它重设一遍密码（幂等），半途失败/并发撞车靠这一句自愈。
      await this.db.query(`ALTER ROLE ${quoteIdent(role)} PASSWORD ${quoteLiteral(password)}`);
      await this.db.query(
        `GRANT CONNECT ON DATABASE ${quoteIdent(this.target.database)} TO ${quoteIdent(role)}`,
      );
      await this.db.query(
        `GRANT USAGE, CREATE ON SCHEMA ${quoteIdent(schema)} TO ${quoteIdent(role)}`,
      );
      await this.db.query(`ALTER ROLE ${quoteIdent(role)} SET search_path = ${quoteIdent(schema)}`);
    } catch (error) {
      throw new Error(`模块专属库开通失败（module=${moduleId}）：${redactSecret(errorMessage(error), password)}`);
    }
    return buildModuleDsn(this.target, role, password);
  }

  async deprovision(moduleId: string): Promise<void> {
    const schema = moduleSchemaName(moduleId);
    const role = moduleRoleName(moduleId);
    try {
      // 顺序是契约：先 schema 后角色（schema 里的对象随 CASCADE 走，角色才删得掉）。
      await this.db.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
      if (!(await this.roleExists(role))) return;
      // 库级授权挂在共享目录（pg_shdepend）上：不先收回，DROP ROLE 会以
      // 「privileges for database …」拒删（PG 15.4 实测）。收回是幂等的。
      await this.db.query(
        `REVOKE ALL ON DATABASE ${quoteIdent(this.target.database)} FROM ${quoteIdent(role)}`,
      );
      await this.db.query(`DROP ROLE IF EXISTS ${quoteIdent(role)}`);
    } catch (error) {
      throw new Error(`模块专属库回收失败（module=${moduleId}）：${errorMessage(error)}`);
    }
  }

  /** 建角色（不存在才建）；已存在则跳过——密码由调用方随后统一对齐到 DSN 真相源。 */
  private async ensureRole(role: string, password: string): Promise<void> {
    if (await this.roleExists(role)) return;
    try {
      await this.db.query(`CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD ${quoteLiteral(password)}`);
    } catch (error) {
      // 并发首建：另一路刚建好（42710），不当作失败，后续 ALTER/GRANT 照常补齐。
      if (!isDuplicateObject(error)) throw error;
    }
  }

  private async roleExists(role: string): Promise<boolean> {
    const result = await this.db.query('SELECT 1 AS ok FROM pg_roles WHERE rolname = $1', [role]);
    return result.rows.length > 0;
  }
}
