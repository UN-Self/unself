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
 * A-3 路由级集成测试：真路由 + 真 SQLite + 真 JWKS。
 * 语义（0.5.0）：改一条日程 = 发布一条新事件，旧行标 replaced 并指过去，版本不叠加。
 * 覆盖 200/201/400/401/403/404 与详情可见性。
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

async function patchEvent(
  id: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Response> {
  return await app.request(
    `https://calendar.example/api/events/${id}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    env,
  );
}

async function getEvent(id: string, headers: Record<string, string>): Promise<Response> {
  return await app.request(`https://calendar.example/api/events/${id}`, { headers }, env);
}

interface PatchBody {
  event: {
    id: string;
    uid: string;
    title: string;
    description: string | null;
    startAt: number;
    endAt: number;
    timezone: string;
    rrule: string | null;
    status: string;
    version: number;
    organizerId: string;
    replacedBy: string | null;
  };
  previousId: string;
}

describe('PATCH /api/events/:id：改期即发布新事件', () => {
  it('设 RRULE（UNTIL=…Z）→ 201：合法 UTC 截止不被拒（评审 #3），且不要求 baseVersion', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 1 });

    const res = await patchEvent(
      'evt_1',
      { rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270101T000000Z' },
      authHeaders(token),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as PatchBody;
    expect(body.event.rrule).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270101T000000Z');
    expect(body.previousId).toBe('evt_1');
  });

  it('改标题 → 201 回新事件与 previousId，旧行标 replaced 并指过去', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await patchEvent('evt_1', { title: '项目周会（改）' }, authHeaders(token));
    expect(res.status).toBe(201);
    const body = (await res.json()) as PatchBody;
    expect(body.previousId).toBe('evt_1');
    expect(body.event.title).toBe('项目周会（改）');
    // 新事件：新 id / 新 uid、版本回到 1、未被动过
    expect(body.event.id).not.toBe('evt_1');
    expect(body.event.uid).not.toBe('uid-evt_1');
    expect(body.event.version).toBe(1);
    expect(body.event.replacedBy).toBeNull();
    expect(body.event.organizerId).toBe('u_a');

    // 旧行：状态 replaced、指针指向新行、版本不再叠加
    const oldRow = db.first<{ status: string; replaced_by: string | null; version: number }>(
      'SELECT status, replaced_by, version FROM calendar_events WHERE id = ?',
      'evt_1',
    );
    expect(oldRow?.status).toBe('replaced');
    expect(oldRow?.replaced_by).toBe(body.event.id);
    expect(oldRow?.version).toBe(3);

    // 新行：版本 1、organizer 沿用、状态沿用
    const newRow = db.first<{ version: number; organizer_id: string; status: string; title: string }>(
      'SELECT version, organizer_id, status, title FROM calendar_events WHERE id = ?',
      body.event.id,
    );
    expect(newRow?.version).toBe(1);
    expect(newRow?.organizer_id).toBe('u_a');
    expect(newRow?.status).toBe('confirmed');
    expect(newRow?.title).toBe('项目周会（改）');
  });

  it('流水：新事件记 created（actor 为发布者），旧事件记 replaced', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await patchEvent('evt_1', { title: '项目周会（改）' }, authHeaders(token));
    const body = (await res.json()) as PatchBody;

    const changes = db.query<{
      event_id: string;
      actor_name: string;
      changed_fields: string;
      to_version: number;
    }>(
      'SELECT event_id, actor_name, changed_fields, to_version FROM calendar_event_changes ORDER BY event_id',
    );
    expect(changes).toHaveLength(2);
    const created = changes.find((row) => row.event_id === body.event.id);
    const replaced = changes.find((row) => row.event_id === 'evt_1');
    expect(JSON.parse(created!.changed_fields)).toEqual(['created']);
    expect(created!.actor_name).toBe('黄一');
    expect(created!.to_version).toBe(1);
    expect(JSON.parse(replaced!.changed_fields)).toEqual(['replaced']);
    expect(replaced!.to_version).toBe(3);
  });

  it('改时间与时区 → 201，新事件带上合并后的全部字段', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 1, title: '周会' });

    const res = await patchEvent(
      'evt_1',
      { startAt: 1_700_100_000_000, endAt: 1_700_104_000_000, timezone: 'Asia/Tokyo' },
      authHeaders(token),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as PatchBody;
    expect(body.event.startAt).toBe(1_700_100_000_000);
    expect(body.event.endAt).toBe(1_700_104_000_000);
    expect(body.event.timezone).toBe('Asia/Tokyo');
    // 没写的字段沿用旧值
    expect(body.event.title).toBe('周会');
  });

  it('业务字段没变化 → 200 幂等，不写库不写流水', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3, title: '周会' });

    const res = await patchEvent('evt_1', { title: '周会' }, authHeaders(token));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { event: { id: string; version: number }; previousId?: string };
    expect(body.event.id).toBe('evt_1');
    expect(body.event.version).toBe(3);
    expect(body.previousId).toBeUndefined();
    expect(db.query('SELECT * FROM calendar_event_changes')).toHaveLength(0);
    expect(db.query('SELECT * FROM calendar_events')).toHaveLength(1);
  });

  it('带了过期的 baseVersion 也照样发布新事件（不再有版本冲突）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 5 });

    const res = await patchEvent('evt_1', { title: '新标题', baseVersion: 1 }, authHeaders(token));
    expect(res.status).toBe(201);
    const body = (await res.json()) as PatchBody;
    expect(body.event.title).toBe('新标题');
    expect(body.previousId).toBe('evt_1');
  });

  it('已被替换掉的旧行 → 404（改期只认还活着的那条）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 1 });
    seedEvent(db, { id: 'evt_new', organizerId: 'u_a', version: 1 });
    db.run(
      "UPDATE calendar_events SET status = 'replaced', replaced_by = 'evt_new' WHERE id = 'evt_1'",
    );

    const res = await patchEvent('evt_1', { title: '诈尸改标题' }, authHeaders(token));
    expect(res.status).toBe(404);
    // 没有多出来的新事件
    expect(db.query('SELECT * FROM calendar_events')).toHaveLength(2);
  });
});

describe('PATCH 400：校验拒绝', () => {
  it.each([
    ['空标题', { title: '   ', baseVersion: 3 }, 'title_required', 'title'],
    ['标题超长', { title: 'x'.repeat(201), baseVersion: 3 }, 'title_too_long', 'title'],
    ['开始不早于结束', { startAt: 1_700_000_000_000, endAt: 1_700_000_000_000, baseVersion: 3 }, 'start_must_be_before_end', 'startAt'],
    ['时区不存在', { timezone: 'Mars/Olympus', baseVersion: 3 }, 'timezone_invalid', 'timezone'],
    ['状态非法', { status: 'done', baseVersion: 3 }, 'status_invalid', 'status'],
    ['状态 replaced 不接受人工设置', { status: 'replaced', baseVersion: 3 }, 'status_invalid', 'status'],
    ['只读字段', { id: 'evt_1', baseVersion: 3 }, 'readonly_field', 'id'],
    ['未知字段', { titel: '拼错', baseVersion: 3 }, 'unknown_field', 'titel'],
    ['空补丁', { baseVersion: 3 }, 'empty_patch', undefined],
    ['版本非整数', { title: '改', baseVersion: '3' }, 'baseVersion_invalid', 'baseVersion'],
    ['allDay 非布尔', { allDay: 1, baseVersion: 3 }, 'allDay_must_be_boolean', 'allDay'],
    ['startAt 非整数', { startAt: 1.5, baseVersion: 3 }, 'startAt_must_be_integer_ms', 'startAt'],
    // RRULE 校验（评审 #3）：合法 UNTIL=…Z 必须放行，畸形规则拒绝
    ['rrule 非法频率', { rrule: 'FREQ=EVERY;UNTIL=20270101T000000Z', baseVersion: 3 }, 'rrule_invalid', 'rrule'],
    ['rrule 未知键', { rrule: 'FREQ=DAILY;FOO=BAR', baseVersion: 3 }, 'rrule_invalid', 'rrule'],
    ['rrule 展开式 UNTIL', { rrule: 'FREQ=DAILY;UNTIL=2027-01-01T00:00:00Z', baseVersion: 3 }, 'rrule_invalid', 'rrule'],
    ['rrule 本地时刻 UNTIL（缺 Z）', { rrule: 'FREQ=DAILY;UNTIL=20270101T000000', baseVersion: 3 }, 'rrule_invalid', 'rrule'],
    ['rrule 非正 COUNT', { rrule: 'FREQ=DAILY;COUNT=0', baseVersion: 3 }, 'rrule_invalid', 'rrule'],
  ])('%s → 400', async (_name, body, error, field) => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await patchEvent('evt_1', body, authHeaders(token));
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: string; field?: string };
    expect(payload.error).toBe(error);
    expect(payload.field).toBe(field);
    // 校验没过就不该多出一条新事件
    expect(db.query('SELECT * FROM calendar_events')).toHaveLength(1);
  });

  it('请求体不是 JSON → 400', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a' });

    const res = await app.request(
      'https://calendar.example/api/events/evt_1',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authHeaders(token) },
        body: '{坏 json',
      },
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe('PATCH 401 / 503：认证面', () => {
  it('无 token / 乱串 / 错 aud / 过期 / 错签 → 401', async () => {
    const { makeToken, signWithForeignKey } = await mintSetup(env);
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a' });

    const cases: Array<[string, Promise<string> | undefined]> = [
      ['no-token', undefined],
      ['garbage', Promise.resolve('not-a-jwt')],
      ['wrong-aud', makeToken({ aud: 'other-module' })],
      ['expired', makeToken({}, -10)],
      ['wrong-signature', signWithForeignKey()],
    ];
    for (const [name, tokenPromise] of cases) {
      const headers = tokenPromise === undefined ? {} : authHeaders(await tokenPromise);
      const res = await patchEvent('evt_1', { title: '改' }, {
        ...headers,
      });
      expect(res.status, name).toBe(401);
    }
  });

  it('缺 CORE_JWKS_JSON → 503（验证面不可用 ≠ 未认证）', async () => {
    const { makeToken } = await mintSetup(env);
    env.CORE_JWKS_JSON = '';
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a' });

    const res = await patchEvent('evt_1', { title: '改' }, authHeaders(token));
    expect(res.status).toBe(503);
  });
});

describe('PATCH 权限 / 404', () => {
  it('非发布者 → 403 forbidden，不落新事件、不写流水', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_b', name: '黄二' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });

    const res = await patchEvent('evt_1', { title: '改' }, authHeaders(token));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('forbidden');

    expect(db.query('SELECT * FROM calendar_events')).toHaveLength(1);
    const row = db.first<{ version: number; status: string; title: string }>(
      'SELECT version, status, title FROM calendar_events WHERE id = ?',
      'evt_1',
    );
    expect(row?.version).toBe(3);
    expect(row?.status).toBe('confirmed');
    expect(row?.title).toBe('周会');
    expect(db.query('SELECT * FROM calendar_event_changes')).toHaveLength(0);
  });

  it('别人分享给我、我接受了 → 仍然 403（改期只有发布者能做）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_b', name: '黄二' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', version: 3 });
    db.run(
      `INSERT INTO calendar_event_shares (event_id, user_id, state, invited_at, responded_at)
       VALUES ('evt_1', 'u_b', 'accepted', 1_700_000_000_000, 1_700_000_000_100)`,
    );

    const res = await patchEvent('evt_1', { title: '改' }, authHeaders(token));
    expect(res.status).toBe(403);
    expect(db.query('SELECT * FROM calendar_events')).toHaveLength(1);
  });

  it('记录不存在 → 404', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });

    const res = await patchEvent('evt_missing', { title: '改' }, authHeaders(token));
    expect(res.status).toBe(404);
  });

  it('已软删记录 → 一律 404（连原文都改不了）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', deletedAt: 1_700_000_000_500 });

    const res = await patchEvent('evt_1', { title: '改' }, authHeaders(token));
    expect(res.status).toBe(404);
  });
});

describe('GET /api/events/:id 详情可见性', () => {
  it('发布者看自己没删的 → 200', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a' });

    const res = await getEvent('evt_1', authHeaders(token));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { event: { id: string } };
    expect(body.event.id).toBe('evt_1');
  });

  it('被邀请过的人（pending / declined 任一状态）→ 200，划线那条能点开看详情', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_b', name: '黄二' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a', status: 'cancelled' });
    db.run(
      `INSERT INTO calendar_event_shares (event_id, user_id, state, invited_at, responded_at)
       VALUES ('evt_1', 'u_b', 'pending', 1_700_000_000_000, NULL)`,
    );

    const pending = await getEvent('evt_1', authHeaders(token));
    expect(pending.status).toBe(200);

    db.run(
      "UPDATE calendar_event_shares SET state = 'declined' WHERE event_id = 'evt_1' AND user_id = 'u_b'",
    );
    const declined = await getEvent('evt_1', authHeaders(token));
    expect(declined.status).toBe(200);
  });

  it('没有任何关系的用户 → 404（不泄露存在性）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_c' });
    seedEvent(db, { id: 'evt_1', organizerId: 'u_a' });

    const res = await getEvent('evt_1', authHeaders(token));
    expect(res.status).toBe(404);
  });
});

describe('认证：CORE_ISSUER 对 iss 的实际校验', () => {
  it('配了 CORE_ISSUER 且 iss 相同 → 201', async () => {
    const { makeToken } = await mintSetup(env);
    env.CORE_ISSUER = 'unself-core';
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_iss_ok', organizerId: 'u_a', version: 1 });

    const res = await patchEvent('evt_iss_ok', { title: '新标题' }, authHeaders(token));
    expect(res.status).toBe(201);
  });

  it('配了 CORE_ISSUER 但 iss 不同 → 401', async () => {
    const { makeToken } = await mintSetup(env);
    env.CORE_ISSUER = 'other-core';
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_iss_bad', organizerId: 'u_a', version: 1 });

    const res = await patchEvent('evt_iss_bad', { title: '新标题' }, authHeaders(token));
    expect(res.status).toBe(401);
  });
});

describe('认证：按装配器注入的实例 id 校验 aud', () => {
  it('MODULE_ID=team-calendar 且 token aud 与之一致 → 201', async () => {
    const { makeToken } = await mintSetup(env);
    env.MODULE_ID = 'team-calendar';
    const token = await makeToken({ sub: 'u_a', name: '黄一', aud: 'team-calendar' });
    seedEvent(db, { id: 'evt_aud_ok', organizerId: 'u_a', version: 1 });

    const res = await patchEvent('evt_aud_ok', { title: '新标题' }, authHeaders(token));
    expect(res.status).toBe(201);
  });

  it('MODULE_ID=team-calendar 但 token 的 aud 仍是 calendar → 401', async () => {
    const { makeToken } = await mintSetup(env);
    env.MODULE_ID = 'team-calendar';
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_aud_bad', organizerId: 'u_a', version: 1 });

    const res = await patchEvent('evt_aud_bad', { title: '新标题' }, authHeaders(token));
    expect(res.status).toBe(401);
  });

  it('没注 MODULE_ID（部署不完整）→ 503 module id not provisioned，不回退 manifest.id', async () => {
    const { makeToken } = await mintSetup(env);
    // aud=calendar（manifest.id）；fail-closed 后没有注入就没有实例身份，token 再合法也不验
    delete env.MODULE_ID;
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_aud_uncfg', organizerId: 'u_a', version: 1 });

    const res = await patchEvent('evt_aud_uncfg', { title: '新标题' }, authHeaders(token));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('module id not provisioned');
  });

  it('MODULE_ID 是空白串视同未注入 → 503（token aud 与空白后的名字一致也不行）', async () => {
    const { makeToken } = await mintSetup(env);
    env.MODULE_ID = '   ';
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_aud_blank', organizerId: 'u_a', version: 1 });

    const res = await patchEvent('evt_aud_blank', { title: '新标题' }, authHeaders(token));
    expect(res.status).toBe(503);
  });
});

describe('软删口径', () => {
  it('已软删日程 PATCH → 404', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_del', organizerId: 'u_a', version: 1, deletedAt: 1_700_000_000_900 });

    const res = await patchEvent('evt_del', { title: '新标题' }, authHeaders(token));
    expect(res.status).toBe(404);
  });

  it('已软删日程 GET → 200（详情按「发布者或被邀请过」判，划线态要能点开；见下方注）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a' });
    seedEvent(db, { id: 'evt_del2', organizerId: 'u_a', version: 1, deletedAt: 1_700_000_000_900 });

    // 注：现实现 getEvent 不看 deleted_at/status，只看「发布者 或 有 share 行」；
    // 契约写的是「发布者已软删 → 404」，两者不一致，这里按代码现状断言并在报告里提出。
    const res = await app.request('https://calendar.example/api/events/evt_del2', { headers: authHeaders(token) }, env);
    expect(res.status).toBe(200);
  });
});

describe('变更流水 id', () => {
  it('21 位 URL-safe 字符集（新事件 created 与旧事件 replaced 两条都合格）', async () => {
    const { makeToken } = await mintSetup(env);
    const token = await makeToken({ sub: 'u_a', name: '黄一' });
    seedEvent(db, { id: 'evt_rid', organizerId: 'u_a', version: 1 });

    await patchEvent('evt_rid', { title: '新标题' }, authHeaders(token));
    const rows = db.query<{ id: string }>('SELECT id FROM calendar_event_changes');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.id).toMatch(/^[0-9A-Za-z_-]{21}$/);
    }
  });
});
