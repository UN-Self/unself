// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import app from '../src/index.ts';
import {
  authHeaders,
  createCalendarDb,
  mintSetup,
  seedEvent,
  type CalendarTestDb,
} from './calendar-test-factory.ts';

/**
 * DELETE /api/events/:id 路由级集成测试。
 * 语义（0.5.0，每人独立日历）：发布者删 = 软删（别人那条变划线）；参与者删 = 只摘自己那条关系。
 * 请求体不再解析，baseVersion 并发令牌与 409 这一整类已不存在。
 */

let db: CalendarTestDb;
let env: Record<string, unknown>;

beforeEach(() => {
  db = createCalendarDb();
  env = { DB: db.d1, CORE_JWKS_JSON: '', CORE_ISSUER: '', MODULE_ID: 'calendar' };
});

afterEach(() => {
  db.close();
});

async function deleteEvent(id: string, headers: Record<string, string>): Promise<Response> {
  return await app.request(
    `https://calendar.example/api/events/${id}`,
    { method: 'DELETE', headers },
    env,
  );
}

/** 直插一条参与关系（accepted 才进「我接受的日历」）。 */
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

/** 实例 id fail-closed：部署不完整（未注入）时带 token 的请求 503，不验签不回退默认名。 */
describe('DELETE 认证：缺 MODULE_ID → 503 module id not provisioned', () => {
  it('没注 MODULE_ID → 503，事件未被动过', async () => {
    const { makeToken } = await mintSetup(env);
    delete env.MODULE_ID;
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_uncfg_del', organizerId: 'u_a', version: 2 });

    const res = await deleteEvent('evt_uncfg_del', authHeaders(token));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('module id not provisioned');
    // 事件原样（没被当成 404/403 路径处理，更没被删）
    const row = db.first<{ deleted_at: number | null }>(
      'SELECT deleted_at FROM calendar_events WHERE id = ?',
      'evt_uncfg_del',
    );
    expect(row?.deleted_at).toBeNull();
  });
});

describe('DELETE /api/events/:id 正常路径', () => {
  it('发布者删除 → 200 {ok,id}，主表软删且版本 +1', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await deleteEvent('evt_1', authHeaders(token));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; id: string; detached?: boolean };
    expect(body).toEqual({ ok: true, id: 'evt_1' });

    const row = db.first<{ version: number; deleted_at: number | null }>(
      'SELECT version, deleted_at FROM calendar_events WHERE id = ?',
      'evt_1',
    );
    expect(row?.version).toBe(4);
    expect(row?.deleted_at).not.toBeNull();
  });

  it('删除写流水：changed_fields 恰为 ["deleted"]，记下删除人与新版本', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    await deleteEvent('evt_1', authHeaders(token));
    const changes = db.query<{ changed_fields: string; actor_id: string; actor_name: string; to_version: number }>(
      'SELECT changed_fields, actor_id, actor_name, to_version FROM calendar_event_changes',
    );
    expect(changes).toHaveLength(1);
    expect(JSON.parse(changes[0]!.changed_fields)).toEqual(['deleted']);
    expect(changes[0]!.actor_id).toBe('u_a');
    expect(changes[0]!.actor_name).toBe('黄一');
    expect(changes[0]!.to_version).toBe(4);
  });

  it('软删之后：PATCH → 404，流水只留那条 deleted', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });
    await deleteEvent('evt_1', authHeaders(token));

    const patch = await app.request(
      'https://calendar.example/api/events/evt_1',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authHeaders(token) },
        body: JSON.stringify({ title: '诈尸改标题' }),
      },
      env,
    );
    expect(patch.status).toBe(404);
    // 没落新事件
    expect(db.query('SELECT * FROM calendar_events')).toHaveLength(1);

    const changes = await app.request('https://calendar.example/api/events/changes', { headers: authHeaders(token) }, env);
    expect(changes.status).toBe(200);
    const list = (await changes.json()) as { changes: Array<{ changedFields: string[]; eventId: string }> };
    expect(list.changes).toHaveLength(1);
    expect(list.changes[0]!.eventId).toBe('evt_1');
    expect(list.changes[0]!.changedFields).toEqual(['deleted']);
  });

  it('已删再删 → 404（不泄露存在性，与 PATCH 同口径）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });
    await deleteEvent('evt_1', authHeaders(token));

    const res = await deleteEvent('evt_1', authHeaders(token));
    expect(res.status).toBe(404);
    expect(db.query('SELECT * FROM calendar_event_changes')).toHaveLength(1);
  });

  it('别人分享给我、我接受过 → 200 {detached:true}，只删我这行关系，事件行不动', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_b', name: '黄二' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });
    seedShare('evt_1', 'u_b', 'accepted');
    seedShare('evt_1', 'u_c', 'accepted');

    const res = await deleteEvent('evt_1', authHeaders(token));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; id: string; detached: boolean };
    expect(body).toEqual({ ok: true, id: 'evt_1', detached: true });

    // 我这条关系没了，别人的还在
    expect(
      db.first('SELECT * FROM calendar_event_shares WHERE event_id = ? AND user_id = ?', 'evt_1', 'u_b'),
    ).toBeNull();
    expect(
      db.first('SELECT * FROM calendar_event_shares WHERE event_id = ? AND user_id = ?', 'evt_1', 'u_c'),
    ).not.toBeNull();

    // 事件行原样：没软删、版本不动
    const row = db.first<{ deleted_at: number | null; version: number }>(
      'SELECT deleted_at, version FROM calendar_events WHERE id = ?',
      'evt_1',
    );
    expect(row?.deleted_at).toBeNull();
    expect(row?.version).toBe(3);
    // 摘自己的关系不写删除流水（流水归物件行）
    expect(db.query('SELECT * FROM calendar_event_changes')).toHaveLength(0);
  });

  it('请求体不是 JSON → 仍 200（删除不再解析请求体，旧的 baseVersion 校验整类已删）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await app.request(
      'https://calendar.example/api/events/evt_1',
      {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', ...authHeaders(token) },
        body: '{坏 json',
      },
      env,
    );
    expect(res.status).toBe(200);
    const row = db.first<{ deleted_at: number | null }>(
      'SELECT deleted_at FROM calendar_events WHERE id = ?',
      'evt_1',
    );
    expect(row?.deleted_at).not.toBeNull();
  });
});

describe('DELETE 权限 / 404 / 401', () => {
  it('既不是发布者、也没有关系 → 404，主表未删、不写流水', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_b', name: '黄二' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await deleteEvent('evt_1', authHeaders(token));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('not_found');

    const row = db.first<{ deleted_at: number | null; version: number }>(
      'SELECT deleted_at, version FROM calendar_events WHERE id = ?',
      'evt_1',
    );
    expect(row?.deleted_at).toBeNull();
    expect(row?.version).toBe(3);
    expect(db.query('SELECT * FROM calendar_event_changes')).toHaveLength(0);
  });

  it('记录不存在 → 404', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });

    const res = await deleteEvent('evt_missing', authHeaders(token));
    expect(res.status).toBe(404);
  });

  it('无 token → 401', async () => {
    await mintSetup(env);
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await deleteEvent('evt_1', {});
    expect(res.status).toBe(401);
  });
});
