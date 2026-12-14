// SPDX-License-Identifier: AGPL-3.0-only
import type { EventRow, ShareRow, ShareState } from '../types';
import type { ColumnPatch } from './validate';

/** 日程数据库操作（A-2）：D1 无事务，并发靠带版本号的条件 UPDATE。 */

/** 查一条（含软删的行，调用方自己判 deleted_at）。 */
export async function findEvent(db: D1Database, id: string): Promise<EventRow | null> {
  return await db.prepare('SELECT * FROM calendar_events WHERE id = ?').bind(id).first<EventRow>();
}

/** 条件更新：id、版本号、未删除三者同时对得上才落库，返回受影响行数。 */
export async function updateEventConditional(
  db: D1Database,
  id: string,
  expectedVersion: number,
  columns: ColumnPatch[],
  updatedAt: number,
): Promise<number> {
  if (columns.length === 0) {
    return 0;
  }
  // 列名来自 validate 的白名单映射，不是用户输入；这里是唯一的 SQL 拼接点
  const setClause = columns.map(({ column }) => `${column} = ?`).join(', ');
  const values = columns.map(({ value }) => value);
  const result = await db
    .prepare(
      `UPDATE calendar_events
          SET ${setClause}, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ? AND deleted_at IS NULL`,
    )
    .bind(...values, updatedAt, id, expectedVersion)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * 软删：id、版本号、未删除三者同时对得上才落库，返回受影响行数。
 * 删与改共用一套乐观锁——否则停在旧视图的客户端能把别人刚保存的内容盖掉。
 */
export async function softDeleteEvent(
  db: D1Database,
  id: string,
  expectedVersion: number,
  deletedAt: number,
): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE calendar_events
          SET deleted_at = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ? AND deleted_at IS NULL`,
    )
    .bind(deletedAt, deletedAt, id, expectedVersion)
    .run();
  return result.meta.changes ?? 0;
}

/** 新建：一次性 INSERT 整行（version=1、未删除）。id/uid 由调用方生成。 */
export async function insertEvent(db: D1Database, row: EventRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calendar_events
         (id, uid, title, description, location, start_at, end_at, all_day, timezone,
          organizer_id, response_state, rrule, status, version, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(
      row.id,
      row.uid,
      row.title,
      row.description,
      row.location,
      row.start_at,
      row.end_at,
      row.all_day,
      row.timezone,
      row.organizer_id,
      row.response_state,
      row.rrule,
      row.status,
      row.version,
      row.created_at,
      row.updated_at,
    )
    .run();
}

// ---- 0.5.0：每人独立日历 —— 参与/订阅、分享令牌、改期替换 ----

/** 按分享令牌找事件（发布者取链接、别人点开卡片时用）。 */
export async function findEventByShareToken(
  db: D1Database,
  shareToken: string,
): Promise<EventRow | null> {
  return await db
    .prepare('SELECT * FROM calendar_events WHERE share_token = ?')
    .bind(shareToken)
    .first<EventRow>();
}

/** 写入分享令牌（只在发布者第一次取链接时生成，之后复用）。 */
export async function setShareToken(
  db: D1Database,
  id: string,
  shareToken: string,
): Promise<void> {
  await db
    .prepare('UPDATE calendar_events SET share_token = ?, updated_at = updated_at WHERE id = ?')
    .bind(shareToken, id)
    .run();
}

/** 一条事件的全部参与关系。 */
export async function listSharesOfEvent(db: D1Database, eventId: string): Promise<ShareRow[]> {
  const result = await db
    .prepare('SELECT * FROM calendar_event_shares WHERE event_id = ? ORDER BY invited_at ASC')
    .bind(eventId)
    .all<ShareRow>();
  return result.results;
}

/** 我的一条参与关系（同一条事件最多一条）。 */
export async function findShare(
  db: D1Database,
  eventId: string,
  userId: string,
): Promise<ShareRow | null> {
  return await db
    .prepare('SELECT * FROM calendar_event_shares WHERE event_id = ? AND user_id = ?')
    .bind(eventId, userId)
    .first<ShareRow>();
}

/** 邀请/订阅落库：已有关系不改（拒绝过的人再被邀请时，邀请方要能看到「已拒绝」）。 */
export async function insertShareIfAbsent(
  db: D1Database,
  eventId: string,
  userId: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calendar_event_shares (event_id, user_id, state, invited_at, responded_at)
       VALUES (?, ?, 'pending', ?, NULL)
       ON CONFLICT(event_id, user_id) DO NOTHING`,
    )
    .bind(eventId, userId, now)
    .run();
}

/**
 * 改期搬家：把原关系原样挂到新事件上——状态与两个时间戳都保留。
 * 用它是为了不让「已经接受过」的人被重置成待同意（改期不重置表态）。
 */
export async function carryShare(
  db: D1Database,
  eventId: string,
  userId: string,
  state: ShareState,
  invitedAt: number,
  respondedAt: number | null,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calendar_event_shares (event_id, user_id, state, invited_at, responded_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_id, user_id) DO NOTHING`,
    )
    .bind(eventId, userId, state, invitedAt, respondedAt)
    .run();
}

/** 接受/拒绝：无论原来有没有关系，一律写进目标状态。 */
export async function setShareState(
  db: D1Database,
  eventId: string,
  userId: string,
  state: ShareState,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calendar_event_shares (event_id, user_id, state, invited_at, responded_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_id, user_id) DO UPDATE SET state = excluded.state, responded_at = excluded.responded_at`,
    )
    .bind(eventId, userId, state, now, state === 'pending' ? null : now)
    .run();
}

/** 参与者删掉自己那条：只删关系行，不动物件行。 */
export async function deleteShare(db: D1Database, eventId: string, userId: string): Promise<void> {
  await db
    .prepare('DELETE FROM calendar_event_shares WHERE event_id = ? AND user_id = ?')
    .bind(eventId, userId)
    .run();
}

/** 我收到的待处理邀请（别人还在等我表态）。 */
export async function listPendingShares(
  db: D1Database,
  userId: string,
): Promise<Array<ShareRow & { event: EventRow | null }>> {
  const result = await db
    .prepare(
      `SELECT s.event_id, s.user_id, s.state, s.invited_at, s.responded_at, e.*
         FROM calendar_event_shares s
         LEFT JOIN calendar_events e ON e.id = s.event_id
        WHERE s.user_id = ? AND s.state = 'pending'
        ORDER BY e.start_at ASC`,
    )
    .bind(userId)
    .all<ShareRow & EventRow & { event_id: string }>();
  return result.results.map((row) => ({
    event_id: row.event_id,
    user_id: row.user_id,
    state: row.state as ShareState,
    invited_at: row.invited_at,
    responded_at: row.responded_at,
    event: row.id ? (row as unknown as EventRow) : null,
  }));
}

/**
 * 改期 = 发布新事件：旧行标成 replaced 并指向新行。
 * 条件更新（未删除、仍是 confirmed）保证两个并发改期只有一个把旧行领走。
 */
export async function markReplaced(
  db: D1Database,
  oldId: string,
  newId: string,
  now: number,
): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE calendar_events
          SET status = 'replaced', replaced_by = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL AND status != 'replaced'`,
    )
    .bind(newId, now, oldId)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * 硬删一行（无软删痕迹）。只用于写路径的回滚：改期时新行已落库、旧行却没领走。
 * 条件带 organizer_id：只可能删自己刚插的那条，不误伤别人的数据。
 */
export async function hardDeleteEvent(
  db: D1Database,
  id: string,
  organizerId: string,
): Promise<void> {
  await db
    .prepare('DELETE FROM calendar_events WHERE id = ? AND organizer_id = ?')
    .bind(id, organizerId)
    .run();
}

/** 「同一条日程」的判定式：标题去空格不区分大小写 + 起止相同 + 全天标志相同。 */
const SAME_AS = `lower(trim(title)) = lower(trim(?)) AND start_at = ? AND end_at = ? AND all_day = ?`;

/** 我自己日历里的同一条（用于发布时去重）。 */
export async function findOwnDuplicate(
  db: D1Database,
  userId: string,
  row: Pick<EventRow, 'title' | 'start_at' | 'end_at' | 'all_day'>,
): Promise<EventRow | null> {
  return await db
    .prepare(
      `SELECT * FROM calendar_events
        WHERE organizer_id = ? AND deleted_at IS NULL AND status = 'confirmed' AND ${SAME_AS}
        ORDER BY created_at ASC LIMIT 1`,
    )
    .bind(userId, row.title, row.start_at, row.end_at, row.all_day)
    .first<EventRow>();
}

/** 我日历里接受来的同一条（用于「以后来的那条为准」时把旧关系摘掉）。 */
export async function findAcceptedDuplicateShares(
  db: D1Database,
  userId: string,
  row: Pick<EventRow, 'title' | 'start_at' | 'end_at' | 'all_day'>,
  excludeEventId: string,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT s.event_id AS event_id
         FROM calendar_event_shares s
         JOIN calendar_events e ON e.id = s.event_id
        WHERE s.user_id = ? AND s.state = 'accepted' AND e.id != ? AND ${SAME_AS.replace(/title/g, 'e.title').replace(/start_at/g, 'e.start_at').replace(/end_at/g, 'e.end_at').replace(/all_day/g, 'e.all_day')}`,
    )
    .bind(userId, excludeEventId, row.title, row.start_at, row.end_at, row.all_day)
    .all<{ event_id: string }>();
  return result.results.map((r) => r.event_id);
}

/** 一条事件链上被它替换掉的祖先（改期链：旧行 replaced_by 指向新行，可能多级）。 */
export async function findReplacedAncestorIds(
  db: D1Database,
  eventId: string,
): Promise<string[]> {
  const found: string[] = [];
  let cursor = eventId;
  for (let depth = 0; depth < 50; depth++) {
    const result = await db
      .prepare('SELECT id FROM calendar_events WHERE replaced_by = ?')
      .bind(cursor)
      .all<{ id: string }>();
    const ids = result.results.map((row) => row.id).filter((id) => !found.includes(id));
    if (ids.length === 0) break;
    found.push(...ids);
    cursor = ids[ids.length - 1] as string;
  }
  return found;
}
