// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块迁移的执行面（按文件名记账）：sqlite（#382）与 PostgreSQL（#422）两个适配器共用。
 *
 * 记账表按模块独立成 `<模块名>_migrations`：多个模块共用一个库时，同名的
 * `0001_baseline.sql` 不能互相顶掉。逐文件执行、**整份文件成功才记账**——失败停下，
 * 重跑只补没记上的那几份。
 *
 * **不包事务**：CF 的 D1 没有 BEGIN，迁移链本来就按「单条语句幂等」纪律写
 * （见 docs/modules.md §6），包事务反而与 CF 行为不一致。
 *
 * 方言差异只有两处，由 db 自带的 `dialect` 标记决定（缺省 sqlite：真 D1 绑定没有这个
 * 字段，模块按 D1 写法写就行）：
 * - 记账时间默认值：`datetime('now')` / `to_char(now() AT TIME ZONE 'UTC', …)`（同形状文本）
 * - 幂等插入：`INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`
 * 模块自己的迁移文件仍是模块的活：两种落点都要跑的模块按公共子集写（docs/modules.md §11）。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 迁移落点的方言：决定记账表的两条语句怎么写。 */
export type ModuleMigrationDialect = 'sqlite' | 'postgres';

export interface ModuleMigrationFile {
  name: string;
  sql: string;
}

export interface ModuleMigrationReport {
  applied: string[];
  skipped: string[];
}

/**
 * 迁移执行面的最小要求：`exec` 跑整份迁移文件，`prepare(...).all` 读记账，
 * `prepare(...).bind(...).run` 写记账。sqlite / PG 的 D1 绑定都满足，真 D1 绑定也满足。
 */
export interface ModuleMigrationTarget {
  /** 方言标记；缺省按 sqlite 处理（真 D1 绑定不带这个字段）。 */
  readonly dialect?: ModuleMigrationDialect;
  exec(sql: string): Promise<unknown>;
  prepare(sql: string): {
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    bind(...values: unknown[]): { run(): Promise<unknown> };
  };
}

/** PG 文本时间（与 sqlite 的 `datetime('now')` 同形状：`YYYY-MM-DD HH:MM:SS`，UTC）。 */
const PG_TEXT_NOW = "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')";

/** 记账表名：模块名进 SQL 前先白名单校验（不接受任意字符串拼标识符）。 */
function migrationsTable(module: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(module)) {
    throw new Error(`模块名不合法（只允许小写字母/数字/下划线，且字母开头）：${module}`);
  }
  return `${module}_migrations`;
}

/** 记账表 DDL：两种方言只差时间默认值的写法。 */
function ledgerCreateSql(dialect: ModuleMigrationDialect, table: string): string {
  const now = dialect === 'postgres' ? PG_TEXT_NOW : "datetime('now')";
  return `CREATE TABLE IF NOT EXISTS ${table} (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (${now}))`;
}

/** 记账写入：幂等（重放同一文件不会撞主键）。PG 侧占位符由 pg 适配器改写成 `$1`。 */
function ledgerInsertSql(dialect: ModuleMigrationDialect, table: string): string {
  return dialect === 'postgres'
    ? `INSERT INTO ${table}(name) VALUES(?) ON CONFLICT DO NOTHING`
    : `INSERT OR IGNORE INTO ${table}(name) VALUES(?)`;
}

/** 读迁移目录：按文件名排序（序号前缀即顺序），只取 `.sql`。 */
export async function readModuleMigrations(dir: string): Promise<ModuleMigrationFile[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  return Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(join(dir, name), 'utf8') })),
  );
}

/**
 * 按文件名记账跑迁移。整份文件成功才记账——失败停下，重跑只补没记上的那几份。
 * 不包事务（见文件头：D1 没有 BEGIN，包事务与 CF 行为不一致）。
 */
export async function applyModuleMigrations(
  db: ModuleMigrationTarget,
  module: string,
  files: readonly ModuleMigrationFile[],
): Promise<ModuleMigrationReport> {
  const dialect: ModuleMigrationDialect = db.dialect ?? 'sqlite';
  const table = migrationsTable(module);
  await db.exec(ledgerCreateSql(dialect, table));

  const { results } = await db.prepare(`SELECT name FROM ${table}`).all<{ name: string }>();
  const applied = new Set(results.map((row) => String(row.name)));

  const report: ModuleMigrationReport = { applied: [], skipped: [] };
  for (const file of files) {
    if (applied.has(file.name)) {
      report.skipped.push(file.name);
      continue;
    }
    await db.exec(file.sql);
    await db.prepare(ledgerInsertSql(dialect, table)).bind(file.name).run();
    report.applied.push(file.name);
  }
  return report;
}
