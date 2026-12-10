// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块侧的 sqlite D1 绑定（#382 轨道 D 第二步）。
 *
 * 模块代码写的是 D1：`env.DB.prepare(sql).bind(...).first()/all()/run()` 加一个
 * `batch()`。CF 部署由平台给真 D1；自部署时这份替身把同一个形状坐到 `node:sqlite` 上，
 * 模块的 SQL 与调用点一行不改。
 *
 * sqlite 落点（自部署默认 / 自带库）不需要方言改写：模块 SQL 直接落 sqlite 文件。
 * 平台提供 PG 落点的两条路（#422）：
 * - 模块写两方言公共子集 → 同一个 `env.DB` 换绑 `createPostgresD1` 即可（pg-d1.ts，
 *   占位符 `?` → `$N` 由那层吃掉）
 * - 模块本来就用 SQLite 专属写法（`json_each` / `AUTOINCREMENT` 等）→ 留在本适配器上
 * 两边的 `batch()` 契约一致，见下。
 *
 * `batch()` 的语义按 D1 对齐：**隐式事务**（要么全成要么全败）。所以语句要能重放——
 * 记住「SQL + 参数」，在 BEGIN…COMMIT 之间一口气跑完。`node:sqlite` 是同步 API，
 * 事务里不能有 await（await 会让出微任务，别的请求的语句挤进同一事务）。
 *
 * 迁移记账（`applyModuleMigrations`，按文件名）在 d1-migrations.ts：两种方言共用一份
 * 记账逻辑，本文件只声明自己的方言标记。
 */
import { DatabaseSync } from 'node:sqlite';

import type { ModuleMigrationTarget } from './d1-migrations.js';

// 迁移执行面（按文件名记账）对两种方言通用：同一个 `applyModuleMigrations` 坐进任一适配器。
export { applyModuleMigrations, readModuleMigrations } from './d1-migrations.js';
export type { ModuleMigrationFile, ModuleMigrationReport } from './d1-migrations.js';

/** D1 的 `meta`（这里只填模块真正会读的几项）。 */
export interface SqliteD1Meta {
  changes: number;
  last_row_id: number;
  duration: number;
}

export interface SqliteD1Result<T = Record<string, unknown>> {
  success: true;
  results: T[];
  meta: SqliteD1Meta;
}

export interface SqliteD1RunResult {
  success: true;
  meta: SqliteD1Meta;
}

export interface SqliteD1PreparedStatement {
  bind(...values: unknown[]): SqliteD1PreparedStatement;
  /** 无列名 = 整行（无行回 null）；给列名 = 该列的值（D1 同形）。 */
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<SqliteD1Result<T>>;
  run(): Promise<SqliteD1RunResult>;
}

/** `extends ModuleMigrationTarget`：`applyModuleMigrations` 能直接吃这份绑定（编译期钉住）。 */
export interface SqliteD1Database extends ModuleMigrationTarget {
  /** 方言标记：迁移记账据此选 sqlite 的 `datetime('now')` / `OR IGNORE`。 */
  readonly dialect: 'sqlite';
  prepare(sql: string): SqliteD1PreparedStatement;
  batch(statements: readonly SqliteD1PreparedStatement[]): Promise<Array<SqliteD1Result | SqliteD1RunResult>>;
  exec(sql: string): Promise<{ count: number; duration: number }>;
}

export interface SqliteD1Options {
  /** 库文件路径；`:memory:` = 进程内临时库（测试/自检用）。 */
  path: string;
}

export interface SqliteD1 {
  /** D1 形状的绑定，直接坐进 `env.DB`。 */
  db: SqliteD1Database;
  /** 底层驱动（迁移/自检需要绕过 D1 形状时用）。 */
  raw: DatabaseSync;
  path: string;
  close(): void;
}

/** `node:sqlite` 的行是 null 原型对象，跨实现形状一致要转成普通对象。 */
function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row };
}

/** 内部重放面：batch 要能拿回「SQL + 参数」。 */
interface Replayable {
  readonly sql: string;
  readonly params: readonly unknown[];
}

class SqliteD1Statement implements SqliteD1PreparedStatement, Replayable {
  constructor(
    private readonly driver: DatabaseSync,
    readonly sql: string,
    readonly params: readonly unknown[] = [],
  ) {}

  bind(...values: unknown[]): SqliteD1PreparedStatement {
    return new SqliteD1Statement(this.driver, this.sql, values);
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.driver.prepare(this.sql).get(...(this.params as never[]));
    if (row === undefined || row === null) return null;
    const plain = plainRow(row as Record<string, unknown>);
    if (column !== undefined) return (plain[column] ?? null) as T | null;
    return plain as T;
  }

  async all<T = Record<string, unknown>>(): Promise<SqliteD1Result<T>> {
    const started = Date.now();
    const rows = this.driver.prepare(this.sql).all(...(this.params as never[]));
    return {
      success: true,
      results: rows.map((row) => plainRow(row as Record<string, unknown>) as T),
      meta: { changes: 0, last_row_id: 0, duration: Date.now() - started },
    };
  }

  async run(): Promise<SqliteD1RunResult> {
    return this.runSync();
  }

  /** 同步执行（事务内重放专用：BEGIN…COMMIT 之间不允许 await）。 */
  runSync(): SqliteD1RunResult {
    const started = Date.now();
    const info = this.driver.prepare(this.sql).run(...(this.params as never[]));
    return {
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
        duration: Date.now() - started,
      },
    };
  }
}

/**
 * 打开一个 sqlite 库，返回 D1 形状的绑定。同步驱动 + 同步事务：
 * `batch()` 在 BEGIN…COMMIT 之间一口气跑完，不留 await 缝隙。
 */
export function createSqliteD1(options: SqliteD1Options): SqliteD1 {
  const driver = new DatabaseSync(options.path);
  // 模块库与 core 库是两份文件，但 WAL 对「读多写少 + 定时 GC」同样有益。
  driver.exec('PRAGMA journal_mode = WAL');
  driver.exec('PRAGMA foreign_keys = ON');
  driver.exec('PRAGMA busy_timeout = 5000');

  const db: SqliteD1Database = {
    dialect: 'sqlite',
    prepare: (sql: string) => new SqliteD1Statement(driver, sql),

    batch(statements) {
      // 事务必须把语句发到同一连接：同步驱动上就是同一句柄，顺序跑完才算原子。
      driver.exec('BEGIN');
      try {
        const out = statements.map((statement) => {
          const replayable = statement as unknown as Replayable;
          return new SqliteD1Statement(driver, replayable.sql, replayable.params).runSync();
        });
        driver.exec('COMMIT');
        return Promise.resolve(out);
      } catch (error) {
        driver.exec('ROLLBACK');
        throw error;
      }
    },

    async exec(sql: string) {
      const started = Date.now();
      driver.exec(sql);
      return { count: 1, duration: Date.now() - started };
    },
  };

  return { db, raw: driver, path: options.path, close: () => driver.close() };
}

