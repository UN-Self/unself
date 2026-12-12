// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import { requireAuth, type AppEnv } from '../auth';
import { newId } from '../ids';
import {
  deleteShare,
  findEvent,
  findOwnDuplicate,
  findShare,
  insertChange,
  insertEvent,
  insertShareIfAbsent,
  listSharesOfEvent,
  markReplaced,
  softDeleteEvent,
} from '../events/store';
import { validateCreate, validatePatch, type ColumnPatch } from '../events/validate';
import { rowToEvent, type EventRow } from '../types';

/**
 * 写入语义（0.5.0，每人独立日历）：
 * - 发布：去重后落库（同标题同时段我这边已有就不再建一条）；
 * - 改：发布者改 = 发一条新事件，旧的那条标成 replaced 并指过去，被邀请的人收到新的待同意；
 * - 删：发布者删 = 软删（被邀请人那条变划线）；参与者删 = 只删自己那条关系。
 */

/** 无字段变化的补丁：不新建事件，回当前这条。 */
function unchanged(c: Context<AppEnv>, row: EventRow): Response {
  return c.json({ event: rowToEvent(row) });
}

/** 新建：验 token → 校验 → 去重 → 落库（version=1）→ 写 created 流水 → 201。 */
export async function createEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'body_must_be_json' }, 400);
  }

  const result = validateCreate(raw);
  if (!result.ok) {
    return result.field === undefined
      ? c.json({ error: result.error }, 400)
      : c.json({ error: result.error, field: result.field }, 400);
  }

  const values = result.values;
  const allDay = values.allDay ? 1 : 0;

  // 去重口径：只在我自己的日历里比（每人独立日历），判定键 = 标题 + 起止 + 全天。
  const duplicate = await findOwnDuplicate(c.env.DB, claims.sub, {
    title: values.title,
    start_at: values.startAt,
    end_at: values.endAt,
    all_day: allDay,
  });
  if (duplicate) {
    return c.json({ event: rowToEvent(duplicate), duplicate: true });
  }

  const now = Date.now();
  const id = newId();
  const row = {
    id,
    uid: `${id}@unself`,
    title: values.title,
    description: values.description,
    location: values.location,
    start_at: values.startAt,
    end_at: values.endAt,
    all_day: allDay,
    timezone: values.timezone,
    organizer_id: claims.sub,
    response_state: values.responseState,
    rrule: values.rrule,
    status: values.status,
    version: 1,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    share_token: null,
    replaced_by: null,
  } satisfies EventRow;

  await insertEvent(c.env.DB, row);
  await writeChange(c, row.id, claims.sub, claims.name ?? claims.sub, 0, 1, ['created'], now);

  const created = await findEvent(c.env.DB, id);
  return c.json({ event: rowToEvent(created ?? row) }, 201);
}

/**
 * 改期 = 发布新事件。只有发布者能改（参与者不能，要改只能联系发布者）。
 * 旧行取代后不再可写（404），被邀请人的关系复制成新事件上的 pending（要重新点同意）。
 */
export async function patchEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');
  const id = c.req.param('id') ?? '';

  const row = await findEvent(c.env.DB, id);
  if (!row || row.deleted_at !== null || row.status === 'replaced') {
    return c.json({ error: 'not_found' }, 404);
  }
  if (row.organizer_id !== claims.sub) {
    return c.json({ error: 'forbidden' }, 403);
  }

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'body_must_be_json' }, 400);
  }

  // 补丁规则沿用 validatePatch（只认可编辑字段、不认只读字段），但不吃版本号：
  // 这里不是覆盖同一条记录，而是发一条新事件。
  const checked = validatePatch(raw, row);
  if (!checked.ok) {
    return checked.field === undefined
      ? c.json({ error: checked.error }, 400)
      : c.json({ error: checked.error, field: checked.field }, 400);
  }
  if (checked.changedFields.length === 0) {
    return unchanged(c, row);
  }

  const next = checked.next;
  const now = Date.now();
  const newEventId = newId();
  const created: EventRow = {
    id: newEventId,
    uid: `${newEventId}@unself`,
    title: next.title,
    description: next.description,
    location: next.location,
    start_at: next.startAt,
    end_at: next.endAt,
    all_day: next.allDay ? 1 : 0,
    timezone: next.timezone,
    organizer_id: row.organizer_id,
    response_state: next.responseState,
    rrule: next.rrule,
    status: next.status === 'replaced' ? 'confirmed' : next.status,
    version: 1,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    share_token: null,
    replaced_by: null,
  };

  // 先落新行再取代旧行：中间失败最多多出一条新事件，不会出现「旧的没了、新的也没建」。
  await insertEvent(c.env.DB, created);
  const replaced = await markReplaced(c.env.DB, row.id, newEventId, now);
  if (replaced === 0) {
    return c.json({ error: 'not_found' }, 404);
  }

  // 关系搬家：待同意与已接受的人都改挂到新事件上重新表态；拒绝过的不再打扰。
  for (const share of await listSharesOfEvent(c.env.DB, row.id)) {
    if (share.state !== 'declined') {
      await insertShareIfAbsent(c.env.DB, newEventId, share.user_id, now);
    }
  }

  await writeChange(c, newEventId, claims.sub, claims.name ?? claims.sub, 0, 1, ['created'], now);
  await writeChange(
    c,
    row.id,
    claims.sub,
    claims.name ?? claims.sub,
    row.version,
    row.version,
    ['replaced'],
    now,
  );

  const saved = await findEvent(c.env.DB, newEventId);
  return c.json({ event: rowToEvent(saved ?? created), previousId: row.id }, 201);
}

/**
 * 删除的两种语义：
 * - 我发布的 → 软删，我这边消失，被邀请的人那条变划线；
 * - 别人分享给我、我接受了的 → 只删我这边的参与关系，物件行不动。
 */
export async function deleteEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');
  const id = c.req.param('id') ?? '';

  const row = await findEvent(c.env.DB, id);
  if (!row) return c.json({ error: 'not_found' }, 404);

  if (row.organizer_id === claims.sub) {
    if (row.deleted_at !== null) return c.json({ error: 'not_found' }, 404);
    const now = Date.now();
    await softDeleteEvent(c.env.DB, row.id, row.version, now);
    await writeChange(
      c,
      row.id,
      claims.sub,
      claims.name ?? claims.sub,
      row.version,
      row.version + 1,
      ['deleted'],
      now,
    );
    return c.json({ ok: true, id: row.id });
  }

  const share = await findShare(c.env.DB, id, claims.sub);
  if (!share) return c.json({ error: 'not_found' }, 404);
  await deleteShare(c.env.DB, id, claims.sub);
  return c.json({ ok: true, id: row.id, detached: true });
}

/** 详情读接口：只有发布者与被邀请过的人看得到，其余一律 404（不泄露存在性）。 */
export async function getEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');
  const id = c.req.param('id') ?? '';

  const row = await findEvent(c.env.DB, id);
  if (!row) return c.json({ error: 'not_found' }, 404);
  if (row.organizer_id !== claims.sub) {
    const share = await findShare(c.env.DB, id, claims.sub);
    if (!share) return c.json({ error: 'not_found' }, 404);
  }
  return c.json({ event: rowToEvent(row) });
}

/** 变更流水独立写：失败不回滚主表（同旧口径）。 */
async function writeChange(
  c: Context<AppEnv>,
  eventId: string,
  actorId: string,
  actorName: string,
  fromVersion: number,
  toVersion: number,
  changedFields: string[],
  now: number,
): Promise<void> {
  try {
    await insertChange(
      c.env.DB,
      { id: newId(), eventId, actorId, actorName, fromVersion, toVersion, changedFields },
      now,
    );
  } catch {
    // 有意留空：下一次变更会写入新的记录
  }
}

/** validatePatch 导出的列补丁在别处也用（保持引用不漂）。 */
export type { ColumnPatch };
