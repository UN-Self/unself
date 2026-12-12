// SPDX-License-Identifier: AGPL-3.0-only
import { RRule } from 'rrule';
import { isValidRecurrence } from './validate';
import {
  rowToEvent,
  toMs,
  toMsOrNull,
  type CalendarEvent,
  type CalendarRelation,
  type EventRow,
  type ShareState,
} from '../types';

export interface EventOccurrence {
  eventId: string;
  occurrenceStartAt: number;
  occurrenceEndAt: number;
  /** 'owner' 我发布的；'shared' 别人分享给我且我接受了。 */
  relation: CalendarRelation;
  /** 共享条目的我的态度（owner 为 null）。 */
  shareState: ShareState | null;
  /** 划线态：发布者删了 / 改期替换了 / 取消了——能看详情，动作只剩删除。 */
  struck: boolean;
  event: CalendarEvent;
}

/** 查询行：事件列 + 关系两列（UNION 两支带出来的）。 */
type CalendarRow = EventRow & { relation: string; share_state: string | null };

export class QueryError extends Error {}

/** 从 UTC 时刻取得日程时区的本地时间，供 RRULE 按当地时钟展开。 */
function localClock(ms: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const value = (name: string) => Number(parts.find((p) => p.type === name)?.value);
  return Date.UTC(value('year'), value('month') - 1, value('day'), value('hour'), value('minute'), value('second'), ((ms % 1000) + 1000) % 1000);
}

function localToUtc(clock: number, timezone: string): number {
  let result = clock;
  for (let i = 0; i < 4; i++) result += clock - localClock(result, timezone);
  return result;
}

/** 关键词判定的方言差：SQLite 用 `instr`，PG 用 `strpos`（两边都返回命中位置，0 = 未命中）。
 *  绑定对象自带 `dialect` 标记（core/sdk 的 sqlite/pg 适配器都有），拿不到时按 SQLite 处理。*/
function keywordHit(db: D1Database, column = 'title'): string {
  const dialect = (db as unknown as { dialect?: string }).dialect;
  return dialect === 'postgres' ? `strpos(${column}, ?) > 0` : `instr(${column}, ?) > 0`;
}

/** 划线判定：别人分享给我、而发布者已经删/改期/取消掉的那条。 */
function isStruck(row: CalendarRow): boolean {
  if (row.relation === 'owner') return row.status === 'cancelled';
  return (
    toMsOrNull(row.deleted_at) !== null ||
    row.status === 'replaced' ||
    row.status === 'cancelled'
  );
}

/** 把行按 RRULE 展开成窗口内的发生项（两支查询共用）。 */
function expandRows(rows: CalendarRow[], from: number, to: number): EventOccurrence[] {
  const occurrences: EventOccurrence[] = [];
  for (const row of rows) {
    const event = rowToEvent(row);
    const relation: CalendarRelation = row.relation === 'shared' ? 'shared' : 'owner';
    const shareState = (row.share_state as ShareState | null) ?? null;
    const struck = isStruck(row);
    const append = (start: number, end: number) => {
      if (start < to && end > from) {
        occurrences.push({
          eventId: row.id,
          occurrenceStartAt: start,
          occurrenceEndAt: end,
          relation,
          shareState,
          struck,
          event,
        });
        if (occurrences.length > 500) throw new QueryError('too_many_events');
      }
    };
    const rowStart = toMs(row.start_at);
    const rowEnd = toMs(row.end_at);
    if (!row.rrule) {
      append(rowStart, rowEnd);
      continue;
    }
    try {
      if (!isValidRecurrence(row.rrule)) throw new Error('invalid rule');
      const options = RRule.parseString(row.rrule);
      const startClock = localClock(rowStart, row.timezone);
      const localDuration = localClock(rowEnd, row.timezone) - startClock;
      const duration = rowEnd - rowStart;
      // RRULE 只计算本地钟面，避免其 TZID 实现依赖运行机器的时区。
      // UNTIL 是 UTC 时刻，在转换回真实时刻后再判断。
      const until = options.until?.getTime();
      // COUNT 按有效发生次数计数；跳过不存在的当地时间时不能消耗次数。
      const rule = new RRule({ ...options, count: undefined, until: undefined, dtstart: new Date(startClock) });
      let candidates = 0;
      let validCount = 0;
      // 全天事件跨夏令时时实际长度会变化，多留两天以覆盖窗口左边界。
      const lookback = row.all_day ? Math.max(duration, localDuration) + 172800000 : duration;
      const margin = 172800000;
      const windowStart = options.count == null ? from - lookback - margin : startClock;
      rule.between(new Date(Math.max(-8640000000000000, windowStart)), new Date(Math.min(8640000000000000, to + margin)), true, (date) => {
        if (++candidates > 100000) throw new QueryError('recurrence_too_complex');
        const start = localToUtc(date.getTime(), row.timezone);
        if (localClock(start, row.timezone) !== date.getTime()) return true;
        if (until !== undefined && start > until) return false;
        validCount++;
        const end = row.all_day ? localToUtc(localClock(start, row.timezone) + localDuration, row.timezone) : start + duration;
        append(start, end);
        return options.count == null || validCount < options.count;
      });
    } catch (error) {
      if (error instanceof QueryError) throw error;
      throw new QueryError('invalid_recurrence');
    }
  }
  occurrences.sort((a, b) => a.occurrenceStartAt - b.occurrenceStartAt || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
  return occurrences;
}

/**
 * 我的日历（0.5.0）：我发布的 ∪ 我接受了的。
 * - 我发布的：软删/被替换的不出现；取消的仍出现但标划线。
 * - 接受的：发布者删了、改期替换了、取消了都要出现（标划线），否则参与者那边会凭空少一条；
 * - 待同意的邀请也出现（`shareState='pending'`，前端画半透明），否则收不到邀请的样子。
 */
export async function queryMyCalendar(
  db: D1Database,
  userId: string,
  from: number,
  to: number,
  keyword: string,
): Promise<EventOccurrence[]> {
  const hit = keywordHit(db, 'e.title');
  const rows = await db
    .prepare(
      `SELECT e.*, 'owner' AS relation, NULL AS share_state
         FROM calendar_events e
        WHERE e.organizer_id = ? AND e.deleted_at IS NULL AND e.status != 'replaced'
          AND e.start_at < ? AND (e.rrule IS NOT NULL OR e.end_at > ?) AND ${hit}
       UNION ALL
       SELECT e.*, 'shared' AS relation, s.state AS share_state
         FROM calendar_events e
         JOIN calendar_event_shares s ON s.event_id = e.id
        WHERE s.user_id = ? AND s.state IN ('accepted', 'pending')
          AND e.start_at < ? AND (e.rrule IS NOT NULL OR e.end_at > ?) AND ${hit}`,
    )
    .bind(userId, to, from, keyword, userId, to, from, keyword)
    .all<CalendarRow>();
  return expandRows(rows.results, from, to);
}
