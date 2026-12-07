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

/** DELETE /api/events/:id 路由级集成测试：软删 404 口径、baseVersion 并发令牌、组织者限制、deleted 流水。 */

let db: CalendarTestDb;
let env: Record<string, unknown>;

beforeEach(() => {
  db = createCalendarDb();
  env = { DB: db.d1, CORE_JWKS_JSON: '', CORE_ISSUER: '', MODULE_ID: 'calendar' };
});

afterEach(() => {
  db.close();
});

async function deleteEvent(
  id: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Response> {
  return await app.request(
    `https://calendar.example/api/events/${id}`,
    {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    env,
  );
}

/** 实例 id fail-closed：部署不完整（未注入）时带 token 的请求 503，不验签不回退默认名。 */
describe('DELETE 认证：缺 MODULE_ID → 503 module id not provisioned', () => {
  it('没注 MODULE_ID → 503，事件未被动过', async () => {
    const { makeToken } = await mintSetup(env);
    delete env.MODULE_ID;
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_uncfg_del', organizerId: 'u_a', version: 2 });

    const res = await deleteEvent('evt_uncfg_del', { baseVersion: 2 }, authHeaders(token));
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
  it('创建者带当前版本删除 → 200，主表软删且版本 +1', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(token));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; id: string; version: number };
    expect(body.ok).toBe(true);
    expect(body.id).toBe('evt_1');
    expect(body.version).toBe(4);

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

    await deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(token));
    const changes = db.query<{ changed_fields: string; actor_id: string; actor_name: string; to_version: number }>(
      'SELECT changed_fields, actor_id, actor_name, to_version FROM calendar_event_changes',
    );
    expect(changes).toHaveLength(1);
    expect(JSON.parse(changes[0]!.changed_fields)).toEqual(['deleted']);
    expect(changes[0]!.actor_id).toBe('u_a');
    expect(changes[0]!.actor_name).toBe('黄一');
    expect(changes[0]!.to_version).toBe(4);
  });

  it('软删之后：GET 与 PATCH 一律 404，列表口径同详情', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });
    await deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(token));

    const get = await app.request('https://calendar.example/api/events/evt_1', { headers: authHeaders(token) }, env);
    expect(get.status).toBe(404);

    const patch = await app.request(
      'https://calendar.example/api/events/evt_1',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authHeaders(token) },
        body: JSON.stringify({ title: '诈尸改标题', baseVersion: 4 }),
      },
      env,
    );
    expect(patch.status).toBe(404);

    const changes = await app.request('https://calendar.example/api/events/changes', { headers: authHeaders(token) }, env);
    expect(changes.status).toBe(200);
    const list = (await changes.json()) as { changes: Array<{ changedFields: string[]; eventId: string }> };
    expect(list.changes).toHaveLength(1);
    expect(list.changes[0]!.eventId).toBe('evt_1');
    expect(list.changes[0]!.changedFields).toEqual(['deleted']);
  });

  it('已删再删 → 404（不泄露存在性，与 GET/PATCH 同口径）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });
    await deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(token));

    const res = await deleteEvent('evt_1', { baseVersion: 4 }, authHeaders(token));
    expect(res.status).toBe(404);
    expect(db.query('SELECT * FROM calendar_event_changes')).toHaveLength(1);
  });
});

describe('DELETE 400：校验拒绝', () => {
  it.each([
    ['版本缺失', {}, 'baseVersion_required', 'baseVersion'],
    ['版本非整数', { baseVersion: '3' }, 'baseVersion_invalid', 'baseVersion'],
    ['版本为零', { baseVersion: 0 }, 'baseVersion_invalid', 'baseVersion'],
    ['未知字段', { baseVersion: 3, title: '删日程不该带业务字段' }, 'unknown_field', 'title'],
  ])('%s → 400', async (_name, body, error, field) => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await deleteEvent('evt_1', body, authHeaders(token));
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: string; field?: string };
    expect(payload.error).toBe(error);
    expect(payload.field).toBe(field);
  });

  it('请求体不是 JSON → 400', async () => {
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
    expect(res.status).toBe(400);
  });
});

describe('DELETE 409：版本冲突', () => {
  it('旧版本号删除 → 409 且带回当前 event 与 version，主表未删、不写流水', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3, title: '周会' });

    // 别人先改成 v4
    db.run('UPDATE calendar_events SET version = 4 WHERE id = ?', 'evt_1');

    const res = await deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(token));
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; event: { title: string; version: number }; version: number };
    expect(body.error).toBe('version_conflict');
    expect(body.version).toBe(4);
    expect(body.event.title).toBe('周会');

    const row = db.first<{ deleted_at: number | null }>(
      'SELECT deleted_at FROM calendar_events WHERE id = ?',
      'evt_1',
    );
    expect(row?.deleted_at).toBeNull();
    expect(db.query('SELECT * FROM calendar_event_changes')).toHaveLength(0);
  });

  it('两人同时删同一条：恰好一个 200，另一个被拒，删除只成功一次', async () => {
    const { makeToken } = await mintSetup(env);
    const a = await makeToken({ sub: 'u_a', name: '黄一' });
    const b = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const [resA, resB] = await Promise.all([
      deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(a)),
      deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(b)),
    ]);
    // 同步适配器串行执行时第二个请求预检即见已删 → 404；真并发下落在条件 UPDATE → 409。两者都阻止二次删除
    const statuses = [resA.status, resB.status].sort((x, y) => x - y);
    expect(statuses[0]).toBe(200);
    expect([404, 409]).toContain(statuses[1]);

    const changes = db.query<{ changed_fields: string }>(
      'SELECT changed_fields FROM calendar_event_changes',
    );
    expect(changes).toHaveLength(1);
    expect(JSON.parse(changes[0]!.changed_fields)).toEqual(['deleted']);
  });
});

describe('DELETE 权限 / 404 / 401', () => {
  // #363 把编辑开放到全体成员，但删除保持组织者限定：软删不可逆，权限收窄一档
  it('非创建者 → 403，主表未删、不写流水', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_b', name: '黄二' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await deleteEvent('evt_1', { baseVersion: 3 }, authHeaders(token));
    expect(res.status).toBe(403);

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

    const res = await deleteEvent('evt_missing', { baseVersion: 3 }, authHeaders(token));
    expect(res.status).toBe(404);
  });

  it('无 token → 401', async () => {
    await mintSetup(env);
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await deleteEvent('evt_1', { baseVersion: 3 }, {});
    expect(res.status).toBe(401);
  });
});
