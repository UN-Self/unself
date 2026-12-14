// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import { requireAuth, type AppEnv } from '../auth';
import { newShareToken } from '../ids';
import {
  deleteShare,
  findAcceptedDuplicateShares,
  findEvent,
  findEventByShareToken,
  findOwnDuplicate,
  findReplacedAncestorIds,
  findShare,
  insertShareIfAbsent,
  listPendingShares,
  setShareState,
  setShareToken,
  softDeleteEvent,
} from '../events/store';
import { rowToEvent, toMs, type ShareState } from '../types';

/**
 * 邀请与订阅（0.5.0）：
 * - `POST /api/events/:id/invite`：发布者邀请某个用户 → 一条 pending 关系；
 * - `POST /api/events/:id/share`：发布者取分享链接（链接里是事件的分享令牌，可转发到别的模块渲染成卡片）；
 * - `GET /api/i/:token`：卡片渲染用的摘要（要登录）；
 * - `POST /api/i/:token/respond`：分享链接上的表态。接受时「以后来那条为准」——把我日历里同标题同时段的旧条目摘掉。
 * - `POST /api/events/:id/respond`：站内邀请的表态（邀请流程里拿不到分享令牌）。
 * - `DELETE /api/events/:id/attendees/:userId`（0.5.1）：发布者把某个参与人从这条日程上摘掉（行不存在也回 200）。
 * - `GET /api/invites`：我收到的待处理邀请。
 */

/** 发布者才行：不是发布者一律 404（不泄露存在性）。 */
async function requireOwnEvent(c: Context<AppEnv>, id: string) {
  const claims = c.get('claims');
  const row = await findEvent(c.env.DB, id);
  if (!row || row.deleted_at !== null || row.status === 'replaced') return null;
  if (row.organizer_id !== claims.sub) return null;
  return row;
}

export async function inviteToEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const id = c.req.param('id') ?? '';

  const row = await requireOwnEvent(c, id);
  if (!row) return c.json({ error: 'not_found' }, 404);

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'body_must_be_json' }, 400);
  }
  const userId = (raw as { userId?: unknown })?.userId;
  if (typeof userId !== 'string' || userId.trim().length === 0) {
    return c.json({ error: 'userId_required', field: 'userId' }, 400);
  }
  if (userId === row.organizer_id) {
    return c.json({ error: 'cannot_invite_self', field: 'userId' }, 400);
  }

  await insertShareIfAbsent(c.env.DB, row.id, userId.trim(), Date.now());
  const share = await findShare(c.env.DB, row.id, userId.trim());
  return c.json({ state: (share?.state ?? 'pending') as ShareState });
}

/**
 * 移除参与人（0.5.1 编辑表单里的「× 移除」）：发布者把人从这条日程上摘掉。
 * 只有发布者能删；不是发布者一律 404（同「非发布者不可邀」口径，不泄露存在性）。
 * 行不存在也回 200：摘两次和摘一次结果一样。
 */
export async function removeAttendee(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const id = c.req.param('id') ?? '';

  const row = await requireOwnEvent(c, id);
  if (!row) return c.json({ error: 'not_found' }, 404);

  const userId = (c.req.param('userId') ?? '').trim();
  await deleteShare(c.env.DB, row.id, userId);
  return c.json({ ok: true });
}

export async function shareEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const id = c.req.param('id') ?? '';

  const row = await requireOwnEvent(c, id);
  if (!row) return c.json({ error: 'not_found' }, 404);

  let token = row.share_token;
  if (!token) {
    token = newShareToken();
    await setShareToken(c.env.DB, row.id, token);
  }
  // 相对路径：外部地址由注册表决定，不能由请求 Host 推导（同 feedPath 口径）。
  return c.json({ path: `i/${token}` });
}

export async function listInvites(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');

  const rows = await listPendingShares(c.env.DB, claims.sub);
  const invites = rows
    .filter((row) => row.event !== null)
    .map((row) => {
      const event = rowToEvent(row.event!);
      return {
        eventId: event.id,
        title: event.title,
        startAt: event.startAt,
        endAt: event.endAt,
        allDay: event.allDay,
        timezone: event.timezone,
        location: event.location,
        organizerId: event.organizerId,
        sharedAt: toMs(row.invited_at),
      };
    });
  return c.json({ invites });
}

/** 分享链接的摘要：卡片靠它渲染（标题/时间/地点/发布者 + 我的态度）。 */
export async function getInvite(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');
  const token = c.req.param('token') ?? '';

  const row = await findEventByShareToken(c.env.DB, token);
  if (!row) return c.json({ error: 'not_found' }, 404);

  const share = await findShare(c.env.DB, row.id, claims.sub);
  return c.json({
    event: rowToEvent(row),
    organizerId: row.organizer_id,
    myState: (share?.state ?? null) as ShareState | null,
  });
}

/** 分享链接点进来的表态：令牌定位事件；已被替换/已软删的旧事件不再接受表态。 */
export async function respondToInvite(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const token = c.req.param('token') ?? '';
  const row = await findEventByShareToken(c.env.DB, token);
  if (!row) return c.json({ error: 'not_found' }, 404);
  if (row.deleted_at !== null || row.status === 'replaced') {
    return c.json({ error: 'event_not_current' }, 400);
  }
  return respondToRow(c, row);
}

/** 站内邀请的表态：按事件 id（邀请流程里拿不到分享令牌）。 */
export async function respondToInvitedEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');
  const id = c.req.param('id') ?? '';
  const row = await findEvent(c.env.DB, id);
  // 没有 share 行就当事件不存在（同响应，不泄露存在性）：不接受没被邀请过的人来表态。
  if (!row) return c.json({ error: 'not_found' }, 404);
  const share = await findShare(c.env.DB, id, claims.sub);
  if (!share) return c.json({ error: 'not_found' }, 404);
  if (row.deleted_at !== null || row.status === 'replaced') {
    return c.json({ error: 'event_not_current' }, 400);
  }
  return respondToRow(c, row);
}

async function respondToRow(c: Context<AppEnv>, row: Awaited<ReturnType<typeof findEvent>>): Promise<Response> {
  const claims = c.get('claims');
  if (!row) return c.json({ error: 'not_found' }, 404);
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'body_must_be_json' }, 400);
  }
  const state = (raw as { state?: unknown })?.state;
  if (state !== 'accepted' && state !== 'declined') {
    return c.json({ error: 'state_invalid', field: 'state' }, 400);
  }
  if (row.organizer_id === claims.sub) {
    return c.json({ error: 'cannot_respond_own_event' }, 400);
  }

  const now = Date.now();
  if (state === 'declined') {
    await setShareState(c.env.DB, row.id, claims.sub, 'declined', now);
    return c.json({ ok: true, state });
  }

  // 接受：先按「后来的那条为准」清掉我日历里同标题同时段的旧条目，再落接受关系。
  // 1) 改期链上的祖先（同一条日程的旧版本）先摘掉：接受新版本就意味着旧版本作废。
  for (const ancestorId of await findReplacedAncestorIds(c.env.DB, row.id)) {
    await deleteShare(c.env.DB, ancestorId, claims.sub);
  }
  // 2) 同标题同时段的其它接受条目也摘掉（保留后面这条）。
  const duplicates = await findAcceptedDuplicateShares(c.env.DB, claims.sub, row, row.id);
  for (const oldEventId of duplicates) {
    await deleteShare(c.env.DB, oldEventId, claims.sub);
  }
  // 我自己发布过的同一条也一并让位（软删，不物理删）
  const ownDuplicate = await findOwnDuplicate(c.env.DB, claims.sub, row);
  if (ownDuplicate && ownDuplicate.id !== row.id) {
    await softDeleteEvent(c.env.DB, ownDuplicate.id, ownDuplicate.version, now);
  }

  await setShareState(c.env.DB, row.id, claims.sub, 'accepted', now);
  return c.json({ ok: true, state });
}
