// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import app from '../src/index.ts';
import {
  authHeaders,
  createCalendarDb,
  mintSetup,
  seedEvent,
  type CalendarTestDb,
} from './calendar-test-factory.ts';

/** iCal 订阅路由级用例：令牌签发/替换/撤销/鉴权、坏数据单条跳过。 */

let db: CalendarTestDb;
let env: Record<string, unknown>;

beforeEach(() => {
  db = createCalendarDb();
  env = { DB: db.d1, CORE_JWKS_JSON: '', CORE_ISSUER: '', MODULE_ID: 'calendar' };
});

afterEach(() => {
  db.close();
});

async function createToken(): Promise<{ feedPath: string }> {
  const { makeToken } = await mintSetup(env);
  const jwt = await makeToken({ sub: 'u_a', aud: env.MODULE_ID });
  const res = await app.request('https://calendar.example/api/feed-token', { method: 'POST', headers: authHeaders(jwt) }, env);
  expect(res.status).toBe(200);
  return (await res.json()) as { feedPath: string };
}

function feedTokenOf(feedPath: string): string {
  return feedPath.replace(/^api\/feed\//, '').replace(/\.ics$/, '');
}

/** 直插一条参与关系：accepted 才进「我自己的日历」。 */
function seedShare(eventId: string, userId: string, state: string): void {
  db.run(
    `INSERT INTO calendar_event_shares (event_id, user_id, state, invited_at, responded_at)
     VALUES (?, ?, ?, ?, ?)`,
    eventId,
    userId,
    state,
    1_700_000_000_000,
    state === 'pending' ? null : 1_700_000_000_100,
  );
}

describe('POST /api/feed-token', () => {
  it('生成 → feedPath 指向订阅地址，库中只存令牌哈希', async () => {
    env.MODULE_ID = 'cal-prod-1';
    const { feedPath } = await createToken();
    expect(feedPath).toMatch(/^api\/feed\/[a-f0-9]{64}\.ics$/);
    // 数据库只存哈希，不存明文（已知限制：链接即凭证，泄露即订阅权）
    const rows = db.query<{ token_hash: string }>('SELECT token_hash FROM calendar_feed_tokens');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toBe(feedTokenOf(feedPath));
  });

  it('再次生成 → 旧链接立即失效（每用户只留一个令牌）', async () => {
    const first = await createToken();
    const second = await createToken();
    expect(first.feedPath).not.toBe(second.feedPath);

    const gone = await app.request(`https://calendar.example/${first.feedPath}`, {}, env);
    expect(gone.status).toBe(404);
  });

  it('未认证 → 401', async () => {
    const res = await app.request('https://calendar.example/api/feed-token', { method: 'POST' }, env);
    expect(res.status).toBe(401);
  });
});

describe('DELETE /api/feed-token', () => {
  it('撤销 → 订阅 URL 立即 404', async () => {
    const { feedPath } = await createToken();
    const { makeToken } = await mintSetup(env);
    const jwt = await makeToken({ sub: 'u_a', aud: env.MODULE_ID });

    const del = await app.request('https://calendar.example/api/feed-token', { method: 'DELETE', headers: authHeaders(jwt) }, env);
    expect(del.status).toBe(200);

    const gone = await app.request(`https://calendar.example/${feedPath}`, {}, env);
    expect(gone.status).toBe(404);
  });
});

describe('GET /api/feed/:token.ics', () => {
  it('合法令牌 → text/calendar，含未删日程；软删与取消口径由序列化与查询层负责', async () => {
    seedEvent(db, { id: 'evt_1', title: '周会' });
    seedEvent(db, { id: 'evt_gone', title: '已删', deletedAt: 1_700_000_100_000 });
    const { feedPath } = await createToken();

    const res = await app.request(`https://calendar.example/${feedPath}`, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/calendar');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const ics = await res.text();
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('周会');
  });

  it('只导我自己的日历：我接受的在、待同意的不在、划线态写 STATUS:CANCELLED', async () => {
    // 我自己的
    seedEvent(db, { id: 'evt_own', organizerId: 'u_a', title: '我发起的' });
    // 别人分享给我且我接受了
    seedEvent(db, { id: 'evt_shared', organizerId: 'u_b', title: '别人分享的' });
    seedShare('evt_shared', 'u_a', 'accepted');
    // 别人分享给我、我还没表态
    seedEvent(db, { id: 'evt_pending', organizerId: 'u_b', title: '待同意的' });
    seedShare('evt_pending', 'u_a', 'pending');
    // 别人分享给我、我接受了，但发布者已软删 → 写 CANCELLED
    seedEvent(db, {
      id: 'evt_shared_gone',
      organizerId: 'u_b',
      title: '被取消的',
      startAt: 1_700_002_000_000,
      endAt: 1_700_002_600_000,
      deletedAt: 1_700_003_000_000,
    });
    seedShare('evt_shared_gone', 'u_a', 'accepted');

    const { feedPath } = await createToken();
    const res = await app.request(`https://calendar.example/${feedPath}`, {}, env);
    expect(res.status).toBe(200);
    const ics = await res.text();

    expect(ics).toContain('我发起的');
    expect(ics).toContain('别人分享的');
    expect(ics).not.toContain('待同意的');
    // 划线那条仍导出（第三方日历据此划掉），状态统一成 CANCELLED
    expect(ics).toContain('被取消的');
    expect(ics).toContain('STATUS:CANCELLED');
  });

  it('坏令牌 / 非 .ics → 404，不暴露存在性', async () => {
    const res1 = await app.request('https://calendar.example/api/feed/deadbeef.ics', {}, env);
    expect(res1.status).toBe(404);
    const res2 = await app.request('https://calendar.example/api/feed/not-a-token', {}, env);
    expect(res2.status).toBe(404);
  });

  it('单条坏数据只跳过该条，整份 feed 仍 200（评审附加项）', async () => {
    seedEvent(db, { id: 'evt_ok', title: '好数据' });
    seedEvent(db, { id: 'evt_bad', title: '' }); // 空标题 = invalid_event
    const { feedPath } = await createToken();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await app.request(`https://calendar.example/${feedPath}`, {}, env);
      expect(res.status).toBe(200);
      const ics = await res.text();
      expect(ics).toContain('好数据');
      expect(warn.mock.calls.some((args) => String(args[0]).includes('evt_bad'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
