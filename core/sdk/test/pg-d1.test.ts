// SPDX-License-Identifier: AGPL-3.0-only
/**
 * PG → D1 适配器（#422）：形状、占位符改写、batch 隐式事务。
 * 全部走注入的假连接池——不要求真 PG（单测不该绑外部服务）。
 */
import { describe, expect, it } from 'vitest';

import { applyModuleMigrations, type ModuleMigrationTarget } from '../src/d1-migrations.js';
import {
  createPostgresD1,
  toPgPlaceholders,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResultLike,
} from '../src/pg-d1.js';

interface LoggedQuery {
  sql: string;
  params: readonly unknown[] | undefined;
  /** 语句发到了池子还是事务内的独占连接（batch 必须后者）。 */
  via: 'pool' | 'client';
}

/** 假连接池：记录每条语句的落点，应答由 `respond` 按用例覆写。 */
class FakePool implements PgPoolLike {
  readonly log: LoggedQuery[] = [];
  readonly clients: FakeClient[] = [];
  ended = false;
  respond: (sql: string, params?: readonly unknown[]) => PgQueryResultLike = () => ({ rows: [], rowCount: 0 });

  async query(sql: string, params?: readonly unknown[]): Promise<PgQueryResultLike> {
    this.log.push({ sql, params, via: 'pool' });
    return this.respond(sql, params);
  }

  async connect(): Promise<PgClientLike> {
    const client = new FakeClient(this);
    this.clients.push(client);
    return client;
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

class FakeClient implements PgClientLike {
  released = false;
  constructor(private readonly pool: FakePool) {}

  async query(sql: string, params?: readonly unknown[]): Promise<PgQueryResultLike> {
    this.pool.log.push({ sql, params, via: 'client' });
    return this.pool.respond(sql, params);
  }

  release(): void {
    this.released = true;
  }
}

const DSN = 'postgres://unself_chat:pw@db:5432/unself';

function open(): { pool: FakePool; db: ReturnType<typeof createPostgresD1>['db'] } {
  const pool = new FakePool();
  const { db } = createPostgresD1({ dsn: DSN, pool });
  return { pool, db };
}

describe('createPostgresD1：D1 形状（#422）', () => {
  it('first()：无行回 null；给列名取该列；SQL 的 ? 改写成 $N 后下发', async () => {
    const { pool, db } = open();
    pool.respond = () => ({ rows: [{ id: 7, name: 'room' }], rowCount: 1 });

    expect(await db.prepare('SELECT * FROM chat_rooms WHERE id = ?').bind(7).first()).toEqual({
      id: 7,
      name: 'room',
    });
    expect(pool.log[0]).toMatchObject({ via: 'pool', sql: 'SELECT * FROM chat_rooms WHERE id = $1', params: [7] });

    expect(await db.prepare('SELECT * FROM chat_rooms WHERE id = ?').bind(7).first('name')).toBe('room');

    pool.respond = () => ({ rows: [], rowCount: 0 });
    expect(await db.prepare('SELECT * FROM chat_rooms WHERE id = ?').bind(1).first()).toBeNull();
  });

  it('all() / run()：results 与 meta（changes 取 rowCount；last_row_id 恒 0，PG 没有此行号）', async () => {
    const { pool, db } = open();
    pool.respond = (sql) =>
      sql.startsWith('SELECT')
        ? { rows: [{ id: 1 }, { id: 2 }], rowCount: 2 }
        : { rows: [], rowCount: 3 };

    const all = await db.prepare('SELECT id FROM chat_rooms').all<{ id: number }>();
    expect(all.success).toBe(true);
    expect(all.results).toEqual([{ id: 1 }, { id: 2 }]);
    expect(all.meta).toMatchObject({ changes: 0, last_row_id: 0 });
    expect(all.meta.duration).toBeGreaterThanOrEqual(0);

    const run = await db.prepare('DELETE FROM chat_rooms WHERE id = ?').bind(1).run();
    expect(run.success).toBe(true);
    expect(run.meta).toMatchObject({ changes: 3, last_row_id: 0 });
  });

  it('exec()：整份 SQL 一次发给池子（多语句迁移文件同口径）', async () => {
    const { pool, db } = open();
    const sql = 'CREATE TABLE a (id INTEGER); CREATE TABLE b (id INTEGER);';
    await db.exec(sql);
    expect(pool.log).toEqual([{ sql, params: undefined, via: 'pool' }]);
  });

  it('close() 关池子', async () => {
    const pool = new FakePool();
    const store = createPostgresD1({ dsn: DSN, pool });
    await store.close();
    expect(pool.ended).toBe(true);
  });
});

describe('createPostgresD1.batch()：隐式事务（要么全成要么全败）', () => {
  it('独占一条连接：BEGIN → 逐条重放 → COMMIT，跑完把连接还池', async () => {
    const { pool, db } = open();
    pool.respond = () => ({ rows: [], rowCount: 1 });

    const out = await db.batch([
      db.prepare('INSERT INTO chat_rooms (name) VALUES (?)').bind('general'),
      db.prepare('UPDATE chat_rooms SET name = ? WHERE id = ?').bind('renamed', 2),
    ]);

    expect(pool.log.map((q) => q.sql)).toEqual([
      'BEGIN',
      'INSERT INTO chat_rooms (name) VALUES ($1)',
      'UPDATE chat_rooms SET name = $1 WHERE id = $2',
      'COMMIT',
    ]);
    // 事务内语句必须落在同一条连接上（pool.query 会把语句派发到任意连接，事务就不成立）
    expect(pool.log.every((q) => q.via === 'client')).toBe(true);
    expect(pool.clients).toHaveLength(1);
    expect(pool.clients[0]!.released).toBe(true);
    expect(out).toHaveLength(2);
    expect(out.every((item) => item.success)).toBe(true);
  });

  it('中间一条失败：ROLLBACK、不 COMMIT、连接照样还池，错误往上抛', async () => {
    const { pool, db } = open();
    pool.respond = (sql) => {
      if (sql.startsWith('UPDATE')) throw new Error('constraint boom');
      return { rows: [], rowCount: 1 };
    };

    await expect(
      db.batch([
        db.prepare('INSERT INTO chat_rooms (name) VALUES (?)').bind('general'),
        db.prepare('UPDATE chat_rooms SET name = ? WHERE id = ?').bind('x', 2),
      ]),
    ).rejects.toThrow('constraint boom');

    expect(pool.log.map((q) => q.sql)).toEqual([
      'BEGIN',
      'INSERT INTO chat_rooms (name) VALUES ($1)',
      'UPDATE chat_rooms SET name = $1 WHERE id = $2',
      'ROLLBACK',
    ]);
    expect(pool.log.some((q) => q.sql === 'COMMIT')).toBe(false);
    expect(pool.clients[0]!.released).toBe(true);
  });
});

describe('toPgPlaceholders：? → $N（#422）', () => {
  it('匿名 ? 按出现顺序编号；SQLite 的 ?N 原位改写', () => {
    expect(toPgPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?')).toBe(
      'SELECT * FROM t WHERE a = $1 AND b = $2',
    );
    expect(toPgPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?2')).toBe(
      'SELECT * FROM t WHERE a = $3 AND b = $2',
    );
  });

  it('字符串、标识符、注释里的 ? 不是占位符；jsonb 操作符原样保留', () => {
    expect(toPgPlaceholders("SELECT '?' AS q, a FROM t WHERE a = ?")).toBe(
      "SELECT '?' AS q, a FROM t WHERE a = $1",
    );
    expect(toPgPlaceholders("SELECT * FROM t WHERE data ?| array['a']")).toBe(
      "SELECT * FROM t WHERE data ?| array['a']",
    );
    expect(toPgPlaceholders('SELECT a -- ? 不是占位符\nFROM t WHERE a = ?')).toBe(
      'SELECT a -- ? 不是占位符\nFROM t WHERE a = $1',
    );
    expect(toPgPlaceholders('SELECT /* ? */ a FROM t WHERE a = ?')).toBe(
      'SELECT /* ? */ a FROM t WHERE a = $1',
    );
  });
});

describe('模块迁移记账：方言由适配器不带（#422）', () => {
  it('PG 落点：记账表用 to_char 默认值与 ON CONFLICT，已应用的按文件名跳过', async () => {
    const { pool, db } = open();
    pool.respond = (sql) =>
      /^SELECT name FROM/.test(sql)
        ? { rows: [{ name: '0001_baseline.sql' }], rowCount: 1 }
        : { rows: [], rowCount: 1 };

    const report = await applyModuleMigrations(db, 'chat', [
      { name: '0001_baseline.sql', sql: 'CREATE TABLE IF NOT EXISTS chat_rooms (id INTEGER)' },
      { name: '0002_more.sql', sql: 'ALTER TABLE chat_rooms ADD COLUMN name TEXT' },
    ]);

    expect(report).toEqual({ applied: ['0002_more.sql'], skipped: ['0001_baseline.sql'] });
    const sqls = pool.log.map((q) => q.sql);
    expect(sqls[0]).toContain('to_char(now() AT TIME ZONE');
    expect(sqls[0]).not.toContain("datetime('now')");
    expect(sqls).toContain('ALTER TABLE chat_rooms ADD COLUMN name TEXT');
    expect(sqls.at(-1)).toBe('INSERT INTO chat_migrations(name) VALUES($1) ON CONFLICT DO NOTHING');
    expect(pool.log.at(-1)!.params).toEqual(['0002_more.sql']);
  });

  it('没有 dialect 标记（真 D1 / 老适配器）：仍按 sqlite 方言记账', async () => {
    const sqls: string[] = [];
    const target: ModuleMigrationTarget = {
      async exec(sql) {
        sqls.push(sql);
      },
      prepare(sql) {
        sqls.push(sql);
        return {
          async all<T>(): Promise<{ results: T[] }> {
            return { results: [] };
          },
          bind(...values: unknown[]) {
            return {
              async run() {
                sqls.push(JSON.stringify(values));
              },
            };
          },
        };
      },
    };

    await applyModuleMigrations(target, 'chat', [{ name: '0001_baseline.sql', sql: 'SELECT 1' }]);

    expect(sqls[0]).toContain("datetime('now')");
    expect(sqls[1]).toBe('SELECT name FROM chat_migrations');
    expect(sqls).toContain('INSERT OR IGNORE INTO chat_migrations(name) VALUES(?)');
    expect(sqls.at(-1)).toBe('["0001_baseline.sql"]');
  });
});
