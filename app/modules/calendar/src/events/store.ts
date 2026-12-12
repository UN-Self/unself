// SPDX-License-Identifier: AGPL-3.0-only
import type { ChangeRow, EventRow, ShareRow, ShareState } from '../types';
import type { ColumnPatch } from './validate';

/** 日程数据库操作（A-2）：D1 无事务，并发靠带版本号的条件 UPDATE，流水独立 INSERT 失败不影响主表。 */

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

/** 写一条变更记录（独立 INSERT，失败不回滚主表）。 */
export async function insertChange(
  db: D1Database,
  change: {
    id: string;
    eventId: string;
    actorId: string;
    actorName: string;
    fromVersion: number;
    toVersion: number;
    changedFields: string[];
  },
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calendar_event_changes
        (id, event_id, actor_id, actor_name, from_version, to_version, changed_fields, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      change.id,
      change.eventId,
      change.actorId,
      change.actorName,
      change.fromVersion,
      change.toVersion,
      JSON.stringify(change.changedFields),
      now,
    )
    .run();
}

/** 该日程最近一条变更的操作者名，供 409 让前端显示撞车的人。 */
export async function findLatestActorName(
  db: D1Database,
  eventId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT actor_name FROM calendar_event_changes
        WHERE event_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(eventId)
    .first<{ actor_name: string }>();
  return row?.actor_name ?? null;
}

/** 变更流：since 之后（含当毫秒）的流水，可排除某条日程；重复尾由前端去重。 */
export async function listChanges(
  db: D1Database,
  since: number,
  excludeEventId: string | null,
  limit: number,
): Promise<ChangeRow[]> {
  // where 只取自下面两个固定串，不拼用户输入
  const where = excludeEventId
    ? 'created_at >= ? AND event_id != ?'
    : 'created_at >= ?';
  const binds = excludeEventId ? [since, excludeEventId, limit] : [since, limit];
  const result = await db
    .prepare(
      `SELECT * FROM calendar_event_changes
        WHERE ${where}
        ORDER BY created_at ASC, id ASC
        LIMIT ?`,
    )
    .bind(...binds)
    .all<ChangeRow>();
  return result.results;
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
