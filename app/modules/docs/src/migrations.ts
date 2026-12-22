// SPDX-License-Identifier: AGPL-3.0-only
/**
 * docs 模块的迁移清单（#358 T2）：SQL 以文本方式打进产物，启动时交给 migrate.ts 逐份应用。
 *
 * 构建约定（T1 对齐点）：worker 侧 esbuild 需配置 `loader: { '.sql': 'text' }`；
 * node 侧若走 node:sqlite 也可以直接读磁盘文件，但两边必须用同一份清单与记账键。
 *
 * 两方言各一份目录（docs/modules.md §11）：`migrations/docs/` 是 sqlite 形态，
 * `migrations/docs-pg/` 是 PostgreSQL 形态，**文件名一一对应**（记账键同名，两边跳过/重放口径一致）。
 * 新增迁移 = 两目录各放一份同名文件 + 在这里各补一行，顺序以文件名为准。
 */
import baseline from '../migrations/docs/0001_baseline.sql';
import accessAndUsers from '../migrations/docs/0002_access_and_users.sql';
import baselinePg from '../migrations/docs-pg/0001_baseline.sql';
import accessAndUsersPg from '../migrations/docs-pg/0002_access_and_users.sql';

import type { D1Dialect, D1Executable } from './d1';
import { applyMigrations, type MigrationFile, type MigrationOutcome } from './migrate';

export const DOCS_MIGRATIONS: readonly MigrationFile[] = [
  { name: '0001_baseline.sql', sql: baseline },
  { name: '0002_access_and_users.sql', sql: accessAndUsers },
];

/** sqlite 清单的 PG 对位（同文件名、同顺序）。 */
export const DOCS_MIGRATIONS_PG: readonly MigrationFile[] = [
  { name: '0001_baseline.sql', sql: baselinePg },
  { name: '0002_access_and_users.sql', sql: accessAndUsersPg },
];

/** 按落点方言取清单：缺省 sqlite（真 D1 / node:sqlite 适配器都不带方言标记）。 */
export function docsMigrationsFor(dialect: D1Dialect = 'sqlite'): readonly MigrationFile[] {
  return dialect === 'postgres' ? DOCS_MIGRATIONS_PG : DOCS_MIGRATIONS;
}

/** 启动时调用：建账本 → 跳过已记账文件 → 应用缺失的迁移。 */
export function applyDocsMigrations(db: D1Executable): Promise<MigrationOutcome> {
  return applyMigrations(db, docsMigrationsFor(db.dialect ?? 'sqlite'));
}
