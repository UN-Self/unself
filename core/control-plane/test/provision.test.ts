// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块专属库开通/回收（#422）：fake PG 执行器上的语句形状与收敛语义，
 * 外加 `describe.skipIf` 的真库块（设 UNSELF_TEST_PG_URL 才跑）。
 *
 * fake 只记账语句并向 `pg_roles` 回话——断言打在「发了哪些语句、顺序、返回的 DSN」上，
 * 不模拟 PG 的权限语义（权限真值只能真库验，见文件末尾的真库块与 PR 实测记录）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Pool } from 'pg';

import type { PgQueryable } from '../src/pg';
import {
  buildModuleDsn,
  generateModuleRolePassword,
  moduleRoleName,
  moduleSchemaName,
  parsePgConnectionTarget,
  passwordFromDsn,
  PgModuleDbProvisioner,
  redactSecret,
} from '../src/provision';

const CORE_URL = 'postgres://core:corepw@db.internal:5432/unself';

/** fake PG：记录语句；`pg_roles` 查询回 `roles` 里的集合；CREATE ROLE 记账角色名。 */
class FakePg implements PgQueryable {
  readonly queries: Array<{ sql: string; values?: unknown[] }> = [];
  readonly roles = new Set<string>();
  /** 命中即抛（按语句子串断言错误收敛路径）。 */
  failOn: { match: RegExp; error: Error } | null = null;

  async query(sql: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }> {
    this.queries.push({ sql, values });
    if (this.failOn && this.failOn.match.test(sql)) throw this.failOn.error;
    if (/^SELECT 1 AS ok FROM pg_roles/i.test(sql)) {
      const role = String(values?.[0] ?? '');
      return { rows: this.roles.has(role) ? [{ ok: 1 }] : [], rowCount: null };
    }
    const create = /^CREATE ROLE "([^"]+)"/.exec(sql);
    if (create?.[1]) this.roles.add(create[1]);
    return { rows: [], rowCount: null };
  }

  sqls(): string[] {
    return this.queries.map((q) => q.sql);
  }
}

const provisionerFor = (db: FakePg, password = 'fixed-password-hex') =>
  new PgModuleDbProvisioner(db, { connectionString: CORE_URL, generatePassword: () => password });

describe('PgModuleDbProvisioner.provision（#422 开通）', () => {
  it('首次开通：schema → 角色 → 授权 → search_path 逐条落地，DSN 按连接串拼', async () => {
    const db = new FakePg();
    const dsn = await provisionerFor(db).provision('bridge', null);

    expect(dsn).toBe('postgres://unself_bridge:fixed-password-hex@db.internal:5432/unself');
    expect(db.sqls()).toEqual([
      'CREATE SCHEMA IF NOT EXISTS "bridge"',
      'SELECT 1 AS ok FROM pg_roles WHERE rolname = $1',
      'CREATE ROLE "unself_bridge" LOGIN PASSWORD \'fixed-password-hex\'',
      'ALTER ROLE "unself_bridge" PASSWORD \'fixed-password-hex\'',
      'GRANT CONNECT ON DATABASE "unself" TO "unself_bridge"',
      'GRANT USAGE, CREATE ON SCHEMA "bridge" TO "unself_bridge"',
      'ALTER ROLE "unself_bridge" SET search_path = "bridge"',
    ]);
    expect(db.roles.has('unself_bridge')).toBe(true);
  });

  it('已有 DSN：不重建角色，密码从 DSN 取回并重下发同一条（每次握手重下发存量 DSN）', async () => {
    const db = new FakePg();
    db.roles.add('unself_bridge');
    const existing = 'postgres://unself_bridge:oldpw@db.internal:5432/unself';

    const dsn = await provisionerFor(db).provision('bridge', existing);

    expect(dsn).toBe(existing);
    // 角色已在 → 不 CREATE ROLE；密码仍按 DSN 对齐一次（自愈点）
    expect(db.sqls()).not.toContain('CREATE ROLE "unself_bridge" LOGIN PASSWORD \'fixed-password-hex\'');
    expect(db.sqls()).toContain('ALTER ROLE "unself_bridge" PASSWORD \'oldpw\'');
  });

  it('角色建了 schema 没建（上次半途失败）：重跑补齐 schema 与授权', async () => {
    const db = new FakePg();
    db.roles.add('unself_bridge');

    await provisionerFor(db).provision('bridge', null);

    const sqls = db.sqls();
    expect(sqls[0]).toBe('CREATE SCHEMA IF NOT EXISTS "bridge"');
    expect(sqls).toContain('GRANT USAGE, CREATE ON SCHEMA "bridge" TO "unself_bridge"');
    expect(sqls).toContain('ALTER ROLE "unself_bridge" SET search_path = "bridge"');
    // 角色在、DSN 丢了：现生成密码并写进角色（否则下发 DSN 认不上）
    expect(sqls).toContain('ALTER ROLE "unself_bridge" PASSWORD \'fixed-password-hex\'');
  });

  it('并发首建撞车（42710 duplicate_object）视作已建，授权照常补齐', async () => {
    const db = new FakePg();
    const duplicate = Object.assign(new Error('role "unself_bridge" already exists'), { code: '42710' });
    db.failOn = { match: /^CREATE ROLE/, error: duplicate };

    const dsn = await provisionerFor(db).provision('bridge', null);

    expect(dsn).toBe('postgres://unself_bridge:fixed-password-hex@db.internal:5432/unself');
    expect(db.sqls()).toContain('GRANT CONNECT ON DATABASE "unself" TO "unself_bridge"');
  });

  it('开通失败：错误带模块与原因，密码已从文案里剥掉', async () => {
    const db = new FakePg();
    const leaky = new Error(
      "syntax error at or near \"fixed-password-hex\" (CREATE ROLE \"unself_bridge\" LOGIN PASSWORD 'fixed-password-hex')",
    );
    db.failOn = { match: /^CREATE ROLE/, error: leaky };

    await expect(provisionerFor(db).provision('bridge', null)).rejects.toThrow(/module=bridge/);
    await expect(provisionerFor(db).provision('bridge', null)).rejects.toThrow(/syntax error/);
    await expect(provisionerFor(db).provision('bridge', null)).rejects.not.toThrow(/fixed-password-hex/);
  });

  it('模块 id 形状非法：直接拒，不进 SQL（拼不进额外语句）', async () => {
    const db = new FakePg();
    const evil = 'bridge"; DROP SCHEMA public CASCADE; --';
    await expect(provisionerFor(db).provision(evil, null)).rejects.toThrow(/不能用作专属 schema 名/);
    expect(db.queries).toHaveLength(0);
  });
});

describe('PgModuleDbProvisioner.deprovision（#422 回收）', () => {
  it('先 DROP SCHEMA … CASCADE 再收回库授权、最后 DROP ROLE', async () => {
    const db = new FakePg();
    db.roles.add('unself_bridge');

    await provisionerFor(db).deprovision('bridge');

    expect(db.sqls()).toEqual([
      'DROP SCHEMA IF EXISTS "bridge" CASCADE',
      'SELECT 1 AS ok FROM pg_roles WHERE rolname = $1',
      'REVOKE ALL ON DATABASE "unself" FROM "unself_bridge"',
      'DROP ROLE IF EXISTS "unself_bridge"',
    ]);
  });

  it('幂等：角色本来就不在 → 只删 schema 就收手（REVOKE/DROP 不发给不存在的角色）', async () => {
    const db = new FakePg();

    await provisionerFor(db).deprovision('bridge');

    expect(db.sqls()).toEqual([
      'DROP SCHEMA IF EXISTS "bridge" CASCADE',
      'SELECT 1 AS ok FROM pg_roles WHERE rolname = $1',
    ]);
  });

  it('回收失败：错误带模块与原因', async () => {
    const db = new FakePg();
    db.failOn = { match: /^DROP SCHEMA/, error: new Error('must be owner of schema bridge') };

    await expect(provisionerFor(db).deprovision('bridge')).rejects.toThrow(
      /module=bridge.*must be owner of schema bridge/,
    );
  });
});

describe('DSN 拼装与密码形状（#422 契约）', () => {
  it('连接串 → 模块可用地址：默认端口 5432、库名取路径', () => {
    expect(parsePgConnectionTarget('postgres://core:pw@db.internal/unself')).toEqual({
      host: 'db.internal',
      port: '5432',
      database: 'unself',
    });
    expect(parsePgConnectionTarget('postgresql://core:pw@db.internal:6543/unself_prod')).toEqual({
      host: 'db.internal',
      port: '6543',
      database: 'unself_prod',
    });
  });

  it('非 URL 形态连接串：报原因，不猜', () => {
    expect(() => parsePgConnectionTarget('host=db.internal user=core dbname=unself')).toThrow(/不是 URL 形态/);
  });

  it('角色/schema 命名与 DSN 往返：密码取回不丢字符', () => {
    expect(moduleSchemaName('bridge')).toBe('bridge');
    expect(moduleRoleName('bridge')).toBe('unself_bridge');
    const dsn = buildModuleDsn({ host: 'db.internal', port: '5432', database: 'unself' }, 'unself_bridge', 'a1b2');
    expect(dsn).toBe('postgres://unself_bridge:a1b2@db.internal:5432/unself');
    expect(passwordFromDsn(dsn)).toBe('a1b2');
    expect(passwordFromDsn(null)).toBeNull();
    expect(passwordFromDsn('not a dsn')).toBeNull();
  });

  it('随机密码是 hex（DDL 字面量与 DSN 都不需转义），长度随字节数', () => {
    const password = generateModuleRolePassword();
    expect(password).toMatch(/^[0-9a-f]{48}$/);
    expect(generateModuleRolePassword(4)).toMatch(/^[0-9a-f]{8}$/);
  });

  it('redactSecret：多处出现全部替换', () => {
    expect(redactSecret('a pw b pw c', 'pw')).toBe('a *** b *** c');
    expect(redactSecret('nothing here', '')).toBe('nothing here');
  });
});

/**
 * 真库块（设 UNSELF_TEST_PG_URL 才跑）：迁移 0019 之后的真表结构上，把开通 → 用下发 DSN
 * 登录 → 数据落在专属 schema → 重跑/密码被改坏后自愈 → 回收 走一遍。fake 测不到权限语义，
 * 「角色删不删得掉」「下发的密码认不认得上」只能真库验。
 *
 * 用法：UNSELF_TEST_PG_URL=postgres://core:pw@127.0.0.1:5432/unself \
 *   pnpm --filter @unself/control-plane test
 * core 连接身份在真实部署里是库属主（compose 自建）；这里同样要求测试账号有 CREATEROLE。
 */
const PG_URL = process.env.UNSELF_TEST_PG_URL;

describe.skipIf(!PG_URL)('PgModuleDbProvisioner（真 PostgreSQL）', () => {
  const moduleId = `probe-${process.pid}-${Date.now().toString(36)}`;
  const schema = moduleSchemaName(moduleId);
  const role = moduleRoleName(moduleId);
  let core: Pool;
  let provisioner: PgModuleDbProvisioner;

  beforeAll(() => {
    core = new Pool({ connectionString: PG_URL, max: 2 });
    provisioner = new PgModuleDbProvisioner(core, { connectionString: PG_URL! });
  });

  afterAll(async () => {
    await provisioner?.deprovision(moduleId).catch(() => undefined);
    await core?.end();
  });

  it('开通 → 下发 DSN 能登录、建表落在专属 schema；重跑幂等；回收后 schema 与角色都不在', async () => {
    const dsn = await provisioner.provision(moduleId, null);
    expect(dsn).toMatch(new RegExp(`^postgres://unself_${moduleId}:[0-9a-f]{48}@`));

    const asModule = new Pool({ connectionString: dsn, max: 1 });
    try {
      await asModule.query('CREATE TABLE IF NOT EXISTS probe_items (id TEXT PRIMARY KEY)');
      await asModule.query("INSERT INTO probe_items (id) VALUES ('a1') ON CONFLICT DO NOTHING");
      // search_path 由角色级设定指向专属 schema：不写 schema 前缀也落对地方
      const landed = await core.query(
        `SELECT count(*)::int AS n FROM "${schema}".probe_items`,
      );
      expect((landed.rows[0] as { n: number }).n).toBe(1);
    } finally {
      await asModule.end();
    }

    // 重跑：不重建角色，DSN 一致（每次握手重下发存量 DSN）
    const again = await provisioner.provision(moduleId, dsn);
    expect(again).toBe(dsn);

    // 半途状态收敛：角色密码被改坏后，存量 DSN 是真相源 → 下一次握手把它拉回来
    await core.query(`ALTER ROLE "${role}" PASSWORD 'broken-password'`);
    await provisioner.provision(moduleId, dsn);
    const relogin = new Pool({ connectionString: dsn, max: 1 });
    try {
      await expect(relogin.query('SELECT 1 AS ok')).resolves.toBeTruthy();
    } finally {
      await relogin.end();
    }

    await provisioner.deprovision(moduleId);
    const schemas = await core.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [schema]);
    expect(schemas.rows).toHaveLength(0);
    const roles = await core.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    expect(roles.rows).toHaveLength(0);

    // 幂等回收：已经回收过再删一次不报错
    await expect(provisioner.deprovision(moduleId)).resolves.toBeUndefined();
  });
});
