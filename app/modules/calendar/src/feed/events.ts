// SPDX-License-Identifier: AGPL-3.0-only
import { toMs, toMsOrNull, type EventRow } from '../types';

/**
 * iCal 导出（0.5.0）：只导我自己的日历 —— 我发布的 ∪ 我接受了的。
 * 被删/被改期替换/被取消的条目也导出（划线态），由 serializeFeed 写成 STATUS:CANCELLED：
 * 第三方日历软件收到取消，会自己把那一条划掉，与模块内的表现一致。
 */
export async function listFeedEvents(db: D1Database, userId: string): Promise<EventRow[]> {
  const result = await db
    .prepare(
      `SELECT e.* FROM calendar_events e
        WHERE e.organizer_id = ? AND e.deleted_at IS NULL AND e.status != 'replaced'
       UNION
       SELECT e.* FROM calendar_events e
         JOIN calendar_event_shares s ON s.event_id = e.id
        WHERE s.user_id = ? AND s.state = 'accepted'
        ORDER BY start_at, id`,
    )
    .bind(userId, userId)
    .all<EventRow>();
  // PG 的 BIGINT 回来是字符串：序列化层按毫秒数字算，这里归一（SQLite 本来给数字，幂等）。
  return result.results.map((row) => ({
    ...row,
    start_at: toMs(row.start_at),
    end_at: toMs(row.end_at),
    created_at: toMs(row.created_at),
    updated_at: toMs(row.updated_at),
    deleted_at: toMsOrNull(row.deleted_at),
  }));
}
