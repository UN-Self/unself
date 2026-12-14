// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import { requireAuth, type AppEnv } from '../auth';
import { newId } from '../ids';
import {
  carryShare,
  deleteShare,
  findEvent,
  findOwnDuplicate,
  findShare,
  hardDeleteEvent,
  insertEvent,
  listSharesOfEvent,
  markReplaced,
  softDeleteEvent,
} from '../events/store';
import { validateCreate, validatePatch, type ColumnPatch } from '../events/validate';
import { rowToEvent, toMs, toMsOrNull, type EventRow, type ShareState } from '../types';

/**
 * 写入语义（0.5.0，每人独立日历）：
 * - 发布：去重后落库（同标题同时段我这边已有就不再建一条）；
 * - 改：发布者改 = 发一条新事件，旧的那条标成 replaced 并指过去；参与人关系搬到新事件上，表态不重置；
 * - 删：发布者删 = 软删（被邀请人那条变划线）；参与者删 = 只删自己那条关系。
 */

/** 无字段变化的补丁：不新建事件，回当前这条。 */
function unchanged(c: Context<AppEnv>, row: EventRow): Response {
  return c.json({ event: rowToEvent(row) });
}

/** 新建：验 token → 校验 → 去重 → 落库（version=1）→ 201。 */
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

  const created = await findEvent(c.env.DB, id);
  return c.json({ event: rowToEvent(created ?? row) }, 201);
}

/**
 * 改期 = 发布新事件。只有发布者能改（参与者不能，要改只能联系发布者）。
 * 旧行取代后不再可写（404）。参与人的关系搬到新事件上并保留原表态（accepted 还是 accepted）。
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
    // 并发窗口：旧行已被别路领走。新行已经落库了，先硬删掉再回 404，不留孤儿行。
    await hardDeleteEvent(c.env.DB, newEventId, claims.sub);
    return c.json({ error: 'not_found' }, 404);
  }

  // 关系搬家：改期不重置表态——已经接受的人搬到新事件上仍是 accepted，待同意的仍是 pending。
  // 时间戳一并原样带过去（没被重新问过，邀请时间与表态时间就不该变）。
  // 拒绝过的不再打扰：他拒绝的是这条日程的这一版排期，保守起见不搬（两选一里选保守的那边）。
  // 旧行的关系一并摘掉：旧行已是 replaced，留在邀请列表里就是一条永远 400 的死条目。
  for (const share of await listSharesOfEvent(c.env.DB, row.id)) {
    await deleteShare(c.env.DB, row.id, share.user_id);
    if (share.state !== 'declined') {
      await carryShare(
        c.env.DB,
        newEventId,
        share.user_id,
        share.state,
        share.invited_at,
        share.responded_at,
      );
    }
  }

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
    return c.json({ ok: true, id: row.id });
  }

  const share = await findShare(c.env.DB, id, claims.sub);
  if (!share) return c.json({ error: 'not_found' }, 404);
  await deleteShare(c.env.DB, id, claims.sub);
  return c.json({ ok: true, id: row.id, detached: true });
}

/** 参与人名单的一行：谁、什么状态、什么时候被邀请/表态。 */
interface EventAttendee {
  userId: string;
  state: ShareState;
  invitedAt: number;
  respondedAt: number | null;
}

/**
 * 详情读接口：只有发布者与被邀请过的人看得到，其余一律 404（不泄露存在性）。
 * 能看这条日程的人（发布者 + 有参与关系的人）都拿到同一份 `attendees`——名单与各人表态全员可见。
 * 发布者本人不在这份名单里（自己是发起者，见 `event.organizerId`），所以条目上不加发起者标识。
 * 划线态（已软删 / 已被改期替换）照旧回 200：前端详情卡要能点开看。
 */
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

  const attendees: EventAttendee[] = (await listSharesOfEvent(c.env.DB, id)).map((share) => ({
    userId: share.user_id,
    state: share.state,
    invitedAt: toMs(share.invited_at),
    respondedAt: toMsOrNull(share.responded_at),
  }));
  return c.json({ event: rowToEvent(row), attendees });
}

/** validatePatch 导出的列补丁在别处也用（保持引用不漂）。 */
export type { ColumnPatch };
