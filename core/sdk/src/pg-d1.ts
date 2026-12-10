// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块侧的 PostgreSQL D1 绑定（#422：自托管形态的数据落点，docs/modules.md §4.2）。
 *
 * 模块代码只写 D1：CF 上由平台给真 D1（专属库绑定）；自托管上 core 在握手时下发
 * 专属 schema 的连接串（`MODULE_DB_DSN`），本适配器把同一个形状坐到 pg 连接池上——
 * 模块的调用点一行不改，`env.DB` 两形态同源。
 *
 * 与 sqlite-d1 的两处差别都收在本文件边界内：
 * - 占位符：模块 SQL 写 `?`（D1 / sqlite 写法），PG 只认 `$N` → `toPgPlaceholders` 原位改写；
 * - `batch()`：D1 的 batch 是**隐式事务**（要么全成要么全败）。连接池会把语句派发到任意
 *   连接，事务就不成立，所以 batch 独占一条连接（connect → BEGIN → 逐条重放 → COMMIT）。
 *
 * 口径差异（模块要心里有数）：PG 没有 `last_insert_rowid`，`meta.last_row_id` 恒 0，
 * 要取自增主键请在语句里写 `RETURNING` 并用 `first()` 读；模块自己的 SQL 仍需落到
 * 两方言公共子集（docs/modules.md §11）。
 */
import { Pool } from 'pg';

import type { ModuleMigrationTarget } from './d1-migrations.js';

/**
 * `pg` 查询结果的最小形状（`Pool` 与 `PoolClient` 都满足）。
 * 只声明用到的那几项：本包的发布签名不引用 `pg` 的类型。
 */
export interface PgQueryResultLike {
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
}

/** 能执行查询的最小面（`Pool` / 事务内的 `PoolClient` 都满足）。 */
export interface PgQueryableLike {
  query(sql: string, values?: readonly unknown[]): Promise<PgQueryResultLike>;
}

/** 事务内连接：跑完必须 `release()` 还给池子。 */
export interface PgClientLike extends PgQueryableLike {
  release(): void;
}

/** 连接池：`query` 走池子，`connect` 独占一条连接（事务专用）。 */
export interface PgPoolLike extends PgQueryableLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

/** D1 的 `meta`（这里只填模块真正会读的几项；`last_row_id` 见文件头）。 */
export interface PostgresD1Meta {
  changes: number;
  last_row_id: number;
  duration: number;
}

export interface PostgresD1Result<T = Record<string, unknown>> {
  success: true;
  results: T[];
  meta: PostgresD1Meta;
}

export interface PostgresD1RunResult {
  success: true;
  meta: PostgresD1Meta;
}

export interface PostgresD1PreparedStatement {
  bind(...values: unknown[]): PostgresD1PreparedStatement;
  /** 无列名 = 整行（无行回 null）；给列名 = 该列的值（D1 同形）。 */
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<PostgresD1Result<T>>;
  run(): Promise<PostgresD1RunResult>;
}

/** `extends ModuleMigrationTarget`：`applyModuleMigrations` 能直接吃这份绑定（编译期钉住）。 */
export interface PostgresD1Database extends ModuleMigrationTarget {
  /** 方言标记：迁移记账据此写 PG 的 `to_char(now() …)` / `ON CONFLICT DO NOTHING`。 */
  readonly dialect: 'postgres';
  prepare(sql: string): PostgresD1PreparedStatement;
  batch(
    statements: readonly PostgresD1PreparedStatement[],
  ): Promise<Array<PostgresD1Result | PostgresD1RunResult>>;
  exec(sql: string): Promise<{ count: number; duration: number }>;
}

export interface PostgresD1Options {
  /** core 握手下发的连接串（`MODULE_DB_DSN`）：`postgres://unself_<id>:<pw>@<host>:5432/<db>`。 */
  dsn: string;
  /** 连接池覆写（测试注入替身；缺省按 dsn 开 pg 池）。 */
  pool?: PgPoolLike;
  /** 池子上限（缺省用 pg 默认的 10）：模块是单进程，够用即可。 */
  max?: number;
}

export interface PostgresD1 {
  /** D1 形状的绑定，直接坐进 `env.DB`。 */
  db: PostgresD1Database;
  /** 底层连接池（自检/关闭用；业务走 `db`）。 */
  pool: PgPoolLike;
  dsn: string;
  /** 关池子（幂等；注入的池子也由这里关）。 */
  close(): Promise<void>;
}

/** 内部重放面：batch 要能拿回「SQL + 参数」，交给事务连接重跑。 */
interface Replayable {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** 结果元信息：`changes` 取驱动给的 rowCount；`last_row_id` 见文件头（PG 无此行号）。 */
function metaOf(rowCount: number | null, started: number): PostgresD1Meta {
  return { changes: rowCount ?? 0, last_row_id: 0, duration: Date.now() - started };
}

class PostgresD1Statement implements PostgresD1PreparedStatement, Replayable {
  constructor(
    private readonly db: PgQueryableLike,
    readonly sql: string,
    readonly params: readonly unknown[] = [],
  ) {}

  bind(...values: unknown[]): PostgresD1PreparedStatement {
    return new PostgresD1Statement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const result = await this.db.query(toPgPlaceholders(this.sql), this.params);
    const row = result.rows[0];
    if (!row) return null;
    if (column !== undefined) return (row[column] ?? null) as T | null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<PostgresD1Result<T>> {
    const started = Date.now();
    const result = await this.db.query(toPgPlaceholders(this.sql), this.params);
    return {
      success: true,
      results: result.rows as T[],
      // 读语句不改行：与 sqlite-d1 同口径（D1 的 changes 在 `all()` 上也是 0）。
      meta: { changes: 0, last_row_id: 0, duration: Date.now() - started },
    };
  }

  async run(): Promise<PostgresD1RunResult> {
    const started = Date.now();
    const result = await this.db.query(toPgPlaceholders(this.sql), this.params);
    return { success: true, meta: metaOf(result.rowCount, started) };
  }
}

/**
 * 打开一个 pg 连接池，返回 D1 形状的绑定。池子是惰性连接的：
 * 本函数不发网络请求，首个查询才建连。
 */
export function createPostgresD1(options: PostgresD1Options): PostgresD1 {
  const pool: PgPoolLike =
    options.pool ??
    (new Pool({
      connectionString: options.dsn,
      ...(options.max === undefined ? {} : { max: options.max }),
    }) as unknown as PgPoolLike);

  const db: PostgresD1Database = {
    dialect: 'postgres',
    prepare: (sql: string) => new PostgresD1Statement(pool, sql),

    async batch(statements) {
      // 事务必须独占一条连接：pool 会把语句派发到任意连接，那样 BEGIN…COMMIT 就不是一回事了。
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out: Array<PostgresD1Result | PostgresD1RunResult> = [];
        for (const statement of statements) {
          const replayable = statement as unknown as Partial<Replayable>;
          if (typeof replayable.sql !== 'string') {
            // 不是本适配器产出的语句（不该发生）：直接跑，保持行为可见（原子性不再保证）。
            out.push(await statement.run());
            continue;
          }
          out.push(await new PostgresD1Statement(client, replayable.sql, replayable.params ?? []).run());
        }
        await client.query('COMMIT');
        return out;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async exec(sql: string) {
      const started = Date.now();
      // 无参数的简单查询协议：整份迁移文件（多条语句）一次发完，与 sqlite 的 exec 同口径。
      await pool.query(sql);
      return { count: 1, duration: Date.now() - started };
    },
  };

  return { db, pool, dsn: options.dsn, close: () => pool.end() };
}

/**
 * 占位符方言改写（#422）：D1/sqlite 的 `?` → PG 的 `$N`。模块 SQL 一行不改。
 *
 * 规则与 SQLite 的占位符语义逐条对齐：
 * - `?N` → `$N`，原位改写、不重排（同一 `?N` 多处引用都变 `$N`，pg 按位置绑定）；
 * - 匿名 `?` 按出现顺序编号，**从本句已有的最大 `?N` 之后接起**（SQLite 的真实语义）；
 * - `?` 后面跟非数字且非空白/`)`/`,`/`;`/行尾（如 jsonb 的 `?|` / `?&` 操作符）原样保留。
 * 单引号字符串、双引号标识符、`--` 行注释与块注释（PG 允许嵌套）里的 `?` 不是占位符。
 */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let anonymous = highestIndexedPlaceholder(sql);
  let i = 0;
  while (i < sql.length) {
    const skipped = skipNonCode(sql, i);
    if (skipped > i) {
      out += sql.slice(i, skipped);
      i = skipped;
      continue;
    }
    const ch = sql[i]!;
    if (ch === '?') {
      const digits = readDigits(sql, i + 1);
      if (digits) {
        out += `$${digits}`;
        i += 1 + digits.length;
        continue;
      }
      const next = i + 1 < sql.length ? sql[i + 1]! : '';
      if (next === '' || /[\s),;]/.test(next)) {
        anonymous += 1;
        out += `$${anonymous}`;
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 第一遍：本句里 `?N` 的最大 N（没有则 0）。匿名占位符从它之后接起。 */
function highestIndexedPlaceholder(sql: string): number {
  let max = 0;
  let i = 0;
  while (i < sql.length) {
    const skipped = skipNonCode(sql, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    const digits = sql[i] === '?' ? readDigits(sql, i + 1) : '';
    if (digits) max = Math.max(max, Number(digits));
    i += 1;
  }
  return max;
}

/** 从 i 起若是字符串/标识符/注释，返回跳过后的下标；否则返回 i（未跳过）。 */
function skipNonCode(sql: string, i: number): number {
  const ch = sql[i]!;
  const next = i + 1 < sql.length ? sql[i + 1]! : '';
  if (ch === "'" || ch === '"') return skipQuoted(sql, i, ch);
  if (ch === '-' && next === '-') {
    const newline = sql.indexOf('\n', i);
    return newline === -1 ? sql.length : newline;
  }
  if (ch === '/' && next === '*') return skipBlockComment(sql, i);
  return i;
}

/** 从 start 处读连续数字，直到非数字；空串表示没有。 */
function readDigits(sql: string, start: number): string {
  let end = start;
  while (end < sql.length && sql[end]! >= '0' && sql[end]! <= '9') end += 1;
  return sql.slice(start, end);
}

/** 从 start 处的引号起吞到闭合引号之后；成对引号为转义。未闭合则吞到末尾。 */
function skipQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/** 从 start 处的 `/*` 起吞到配对 `*\/` 之后（支持嵌套）；未闭合则吞到末尾。 */
function skipBlockComment(sql: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < sql.length) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth += 1;
      i += 2;
      continue;
    }
    if (sql[i] === '*' && sql[i + 1] === '/') {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return sql.length;
}
