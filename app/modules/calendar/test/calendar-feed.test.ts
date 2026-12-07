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

/** iCal 订阅路由级用例：令牌签发/替换/撤销/鉴权、instanceId 来自 aud、坏数据单条跳过。 */

let db: CalendarTestDb;
let env: Record<string, unknown>;

beforeEach(() => {
  db = createCalendarDb();
  env = { DB: db.d1, CORE_JWKS_JSON: '', CORE_ISSUER: '', MODULE_ID: 'calendar' };
});

afterEach(() => {
  db.close();
});

async function createToken(): Promise<{ feedPath: string; instanceId: string | null }> {
  const { makeToken } = await mintSetup(env);
  const jwt = await makeToken({ sub: 'u_a', aud: env.MODULE_ID });
  const res = await app.request('https://calendar.example/api/feed-token', { method: 'POST', headers: authHeaders(jwt) }, env);
  expect(res.status).toBe(200);
  return (await res.json()) as { feedPath: string; instanceId: string | null };
}

function feedTokenOf(feedPath: string): string {
  return feedPath.replace(/^api\/feed\//, '').replace(/\.ics$/, '');
}

describe('POST /api/feed-token', () => {
  it('生成 → feedPath + instanceId（= aud 实例 id，397 新字段）', async () => {
    env.MODULE_ID = 'cal-prod-1';
    const { feedPath, instanceId } = await createToken();
    expect(feedPath).toMatch(/^api\/feed\/[a-f0-9]{64}\.ics$/);
    expect(instanceId).toBe('cal-prod-1');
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
