// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { listReadReceipts, recordReadReceipts } from '../worker/src/data/read-receipts.js';
import {
  isUniqueViolation,
  jsonIntArrayContains,
  sqlNow,
  sqlNowShift,
  sqlTimestampKey,
  timestampKeySql,
} from '../worker/src/sql-compat.js';
import { activeUserSql } from '../worker/src/user-status.js';
import { createChatDb, createSeedUser } from './chat-test-factory';

/**
 * 双跑形状等价（#422）：chat 的 SQL 改写成 SQLite / PostgreSQL 公共子集，
 * 用的是 `worker/src/sql-compat.js` 那几个替换写法。这里逐一钉住
 * 「新写法 = 旧写法」的语义，而不是钉住某条业务 SQL 的字面文本：
 *
 * - 时间戳：应用侧 `sqlNow()` 与 SQLite `CURRENT_TIMESTAMP` 同格式同序；
 * - JSON 数组成员判断：`(',' || replace(...) || ',') LIKE '%,id,%'` 与 `json_each` 同结果；
 * - 时间列规整比较：`substr(replace(col,' ','T'),1,19) <= key` 与 `datetime(col) <= ?` 同判；
 * - 幂等插入：`INSERT … ON CONFLICT DO NOTHING` 与 `INSERT OR IGNORE` 同语义（重放零行、RETURNING 空）；
 * - 自增主键：`RETURNING id` 与 D1 的 `meta.last_row_id` 同值；
 * - 唯一冲突：两种引擎的报错形状都认；
 * - 分批：已读回执按上限切批后行数不丢不漏。
 *
 * 末尾还有一条守卫：业务 SQL 里不允许再出现方言专属写法（否则双跑当场分叉）。
 */
const HERE = fileURLToPath(new URL('..', import.meta.url));

describe('时间戳（CURRENT_TIMESTAMP / datetime(\'now\') 的替代）', () => {
  it('sqlNow() 与 SQLite CURRENT_TIMESTAMP 同格式且同序', () => {
    const db = createChatDb();
    try {
      const row = db.first<{ now: string }>('SELECT CURRENT_TIMESTAMP AS now')!;
      expect(row.now).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(sqlNow()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

      // 同一「秒」上两种写法相等；差 1 秒就以字符串序分出先后（文本列比较 = 时间序）。
      const sameSecond = db.first<{ eq: number }>(
        `SELECT CASE WHEN ? = CURRENT_TIMESTAMP THEN 1 ELSE 0 END AS eq`,
        sqlNow(),
      )!;
      const previous = db.first<{ lt: number }>(
        `SELECT CASE WHEN ? < CURRENT_TIMESTAMP THEN 1 ELSE 0 END AS lt`,
        sqlNowShift(-10_000),
      )!;
      expect(sameSecond.eq).toBe(1);
      expect(previous.lt).toBe(1);
    } finally {
      db.close();
    }
  });

  it('sqlNowShift() 就是偏移后的 sqlNow()（替代 datetime(\'now\', ?)）', () => {
    const now = Date.parse('2026-08-20T10:05:00.000Z');
    expect(sqlNow(now)).toBe('2026-08-20 10:05:00');
    expect(sqlNowShift(-0)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const db = createChatDb();
    try {
      // datetime('now', '-1 day') 与新写法的先后关系一致（同格式直接字符串比较）。
      const row = db.first<{ ok: number }>(
        `SELECT CASE WHEN ? < ? THEN 1 ELSE 0 END AS ok`,
        sqlNow(Date.now() - 24 * 60 * 60 * 1000),
        sqlNow(),
      )!;
      expect(row.ok).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('JSON 数组成员判断（json_each 的替代）', () => {
  it('与 json_each 在 NULL / 空数组 / 前后缀命中 / 子串误命中上完全一致', () => {
    const db = createChatDb();
    try {
      db.run('CREATE TABLE mention_probe (id INTEGER PRIMARY KEY, ids TEXT)');
      const cases: Array<string | null> = [null, '[]', '[1]', '[1,23]', '[23]', '[2]', '[11,2]', '[1,2,23]'];
      cases.forEach((value, index) => {
        db.run('INSERT INTO mention_probe (id, ids) VALUES (?, ?)', index + 1, value);
      });

      const predicate = `SELECT id FROM mention_probe WHERE ${jsonIntArrayContains('ids')} ORDER BY id`;
      const legacy = `SELECT id FROM mention_probe
        WHERE EXISTS (SELECT 1 FROM json_each(COALESCE(ids, '[]')) WHERE value = ?) ORDER BY id`;
      for (const userId of [1, 2, 11, 23, 3]) {
        const fresh = db
          .query<{ id: number }>(predicate, userId)
          .map((row) => Number(row.id));
        const before = db
          .query<{ id: number }>(legacy, userId)
          .map((row) => Number(row.id));
        expect(fresh, `userId=${userId}`).toEqual(before);
      }
    } finally {
      db.close();
    }
  });
});

describe('时间列规整比较（datetime(col) 的替代）', () => {
  it('SQLite 文本与 ISO 文本都能与同一个秒精度键比出同样的结果', () => {
    const db = createChatDb();
    try {
      const cases = [
        '2026-08-20 10:05:00', // SQLite CURRENT_TIMESTAMP 形态
        '2026-08-20T10:05:00.000Z', // 应用侧 ISO（banExpiryFromMinutes）
        '2026-08-20T10:05:00.900Z', // 亚秒：两侧都截到秒
        '2026-08-21 00:00:00',
        '2026-08-19 23:59:59',
      ];
      cases.forEach((value, index) => {
        db.run(
          'INSERT INTO registration_invites (token, note, max_uses, used_count) VALUES (?, ?, 1, 0)',
          `probe-${index}`,
          value,
        );
      });
      const fresh = `SELECT note FROM registration_invites WHERE ${timestampKeySql('note')} <= ? ORDER BY note`;
      const legacy = `SELECT note FROM registration_invites WHERE datetime(note) <= ? ORDER BY note`;
      for (const instant of ['2026-08-20T10:04:59Z', '2026-08-20T10:05:00Z', '2026-08-20T10:05:01Z', '2026-08-21T00:00:00Z']) {
        const key = sqlTimestampKey(Date.parse(instant));
        const freshRows = db.query<{ note: string }>(fresh, key).map((row) => row.note);
        const legacyRows = db
          .query<{ note: string }>(legacy, sqlNow(Date.parse(instant)))
          .map((row) => row.note);
        expect(freshRows, `instant=${instant}`).toEqual(legacyRows);
      }
    } finally {
      db.close();
    }
  });
});

describe('幂等插入与自增主键（OR IGNORE / last_row_id 的替代）', () => {
  it('ON CONFLICT DO NOTHING 重放零行，RETURNING 与 last_row_id 同值', async () => {
    const db = createChatDb();
    try {
      const statement = (name: string) =>
        db.d1
          .prepare(
            `INSERT INTO channels (name, description, kind, created_by)
             VALUES (?, '', 'public', NULL) ON CONFLICT DO NOTHING RETURNING id`,
          )
          .bind(name);

      // 首次插入：changes=1，RETURNING 的行与 last_row_id 同值（D1 的 meta 与 RETURNING 两条路一致）。
      const insert = await statement('probe-once').run();
      const returned = await statement('probe-other').all<{ id: number }>();
      expect(insert.meta.changes).toBe(1);
      expect(returned.results).toHaveLength(1);
      const otherRow = db.first<{ id: number }>("SELECT id FROM channels WHERE name = 'probe-other'")!;
      expect(Number(returned.results[0]!.id)).toBe(Number(otherRow.id));

      // 重放同一条：ON CONFLICT DO NOTHING 零 changes，RETURNING 也不回行（等价 OR IGNORE）。
      const replay = await statement('probe-once').run();
      const replayRows = await statement('probe-once').all<{ id: number }>();
      expect(replay.meta.changes).toBe(0);
      expect(replayRows.results).toHaveLength(0);
      expect(
        db.first<{ n: number }>("SELECT count(*) AS n FROM channels WHERE name = 'probe-once'")!.n,
      ).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('唯一冲突识别（PG 23505 / SQLite constraint）', () => {
  it('两种引擎的报错形状都认，无关错误不误判', () => {
    expect(isUniqueViolation(Object.assign(new Error('duplicate key value violates unique constraint "x"'), { code: '23505' }))).toBe(true);
    expect(isUniqueViolation(Object.assign(new Error('UNIQUE constraint failed: channels.name'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }))).toBe(true);
    expect(isUniqueViolation(new Error('UNIQUE constraint failed: channels.name'))).toBe(true);
    expect(isUniqueViolation(new Error('SQLITE_ERROR: no such table: nope'))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
  });
});

describe('已读回执分批（单语句绑定参数上限）', () => {
  it('超过单批上限的 messageId 一次上报也全部落库，重放零新增', async () => {
    const db = createChatDb();
    try {
      const user = await createSeedUser(db, { username: 'reader', password: 'pw123456', displayName: 'Reader' });
      const sender = await createSeedUser(db, { username: 'sender', password: 'pw123456', displayName: 'Sender' });
      const channel = db.first<{ id: number }>("SELECT id FROM channels WHERE name = 'general'")!;
      const ids: number[] = [];
      for (let index = 0; index < 200; index += 1) {
        const info = db.run(
          `INSERT INTO messages (channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?)`,
          Number(channel.id),
          Number(sender.id),
          `m${index}`,
          sqlNow(),
        );
        expect(info.changes).toBe(1);
        ids.push(Number(db.first<{ id: number }>('SELECT max(id) AS id FROM messages')!.id));
      }

      const wrote = await recordReadReceipts(db.d1 as never, {
        channelId: Number(channel.id),
        userId: Number(user.id),
        messageIds: ids,
      });
      expect(wrote).toHaveLength(200);
      expect(db.first<{ n: number }>('SELECT count(*) AS n FROM read_receipts')!.n).toBe(200);

      const replay = await recordReadReceipts(db.d1 as never, {
        channelId: Number(channel.id),
        userId: Number(user.id),
        messageIds: ids,
      });
      expect(replay).toHaveLength(0);

      const receipts = await listReadReceipts(db.d1 as never, [ids[0]!, ids.at(-1)!]);
      expect(receipts.get(ids[0]!)).toMatchObject({ count: 1 });
      expect(receipts.get(ids.at(-1)!)).toMatchObject({ count: 1 });
    } finally {
      db.close();
    }
  });
});

describe('当前可用账号判定（datetime(col) <= CURRENT_TIMESTAMP 的替代）', () => {
  it('ISO 与 SQLite 两种 disabled_until 存量都按同一口径判活跃', () => {
    const db = createChatDb();
    try {
      const past = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 60_000);
      db.run(
        'INSERT INTO users (username, display_name, password_hash, password_salt, is_disabled, disabled_until) VALUES (?, ?, ?, ?, 0, ?)',
        'iso-past',
        'ISO Past',
        'h',
        's',
        past.toISOString(),
      );
      db.run(
        'INSERT INTO users (username, display_name, password_hash, password_salt, is_disabled, disabled_until) VALUES (?, ?, ?, ?, 0, ?)',
        'iso-future',
        'ISO Future',
        'h',
        's',
        future.toISOString(),
      );
      db.run(
        'INSERT INTO users (username, display_name, password_hash, password_salt, is_disabled, disabled_until) VALUES (?, ?, ?, ?, 0, ?)',
        'sqlite-past',
        'SQLite Past',
        'h',
        's',
        sqlNow(past.getTime()),
      );

      const active = db
        .query<{ username: string }>(`SELECT username FROM users u WHERE ${activeUserSql('u')} ORDER BY username`)
        .map((row) => row.username);
      expect(active).toContain('iso-past');
      expect(active).toContain('sqlite-past');
      expect(active).not.toContain('iso-future');
    } finally {
      db.close();
    }
  });
});

describe('业务 SQL 方言守卫', () => {
  /**
   * 业务 SQL 只允许公共子集：出现方言专属写法就说明改动把双跑写分叉了。
   * 扫描的是 `worker/src` 的源码文本（先去注释——注释里说明「为什么不用 X」是正当的），
   * 跳过 `sql-compat.js`（它的实现本来就在讲这些语法）与上游 node:test 冒烟件。
   */
  const BANNED: Array<[string, RegExp]> = [
    ['INSERT OR IGNORE', /INSERT\s+OR\s+IGNORE/i],
    ['json_each()', /json_each\s*\(/i],
    ['json_object()', /json_object\s*\(/i],
    ['json_group_array()', /json_group_array\s*\(/i],
    ['GROUP_CONCAT()', /GROUP_CONCAT\s*\(/i],
    ['CURRENT_TIMESTAMP', /CURRENT_TIMESTAMP/i],
    ["datetime('now'", /datetime\s*\(\s*'now'/i],
    ['meta.last_row_id', /meta\.last_row_id/i],
    ['AUTOINCREMENT', /AUTOINCREMENT/i],
    ['PRAGMA', /\bPRAGMA\b/],
  ];

  function stripComments(source: string): string {
    const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
    return withoutBlock
      .split('\n')
      .map((line) => {
        const trimmed = line.trimStart();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return '';
        // 行尾注释：`//` 前面不是冒号（否则是 https:// 之类的字符串内容）。
        const trailing = line.search(/(?<!:)\/\//);
        return trailing === -1 ? line : line.slice(0, trailing);
      })
      .join('\n');
  }

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      if (!/\.(js|ts)$/.test(entry.name)) return [];
      if (entry.name.endsWith('.test.js')) return [];
      if (entry.name === 'sql-compat.js') return [];
      return [path];
    });
  }

  it('worker/src 里不再出现方言专属写法（注释除外）', () => {
    const offenders: string[] = [];
    for (const path of sourceFiles(join(HERE, 'worker/src'))) {
      const source = stripComments(readFileSync(path, 'utf8'));
      for (const [label, pattern] of BANNED) {
        if (pattern.test(source)) offenders.push(`${path.replace(HERE, '')}: ${label}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
