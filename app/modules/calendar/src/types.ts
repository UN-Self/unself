// SPDX-License-Identifier: AGPL-3.0-only

/** 字段契约：库里 snake_case、对外一律 camelCase（与增删查共用）；时间存 UTC 毫秒，时区另存 IANA 名。 */

/** 标题长度上限（校验口径，前后端同源）。 */
export const MAX_TITLE_LENGTH = 200;

/** 日程状态：confirmed 正常、tentative 待定、cancelled 取消但保留、replaced 已被改期替换（0.5.0）。 */
export const EVENT_STATUSES = ['confirmed', 'tentative', 'cancelled', 'replaced'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

/** 参与/订阅状态（邀请与分享链接都落这张表）：pending 待同意、accepted 接受、declined 拒绝。 */
export const SHARE_STATES = ['pending', 'accepted', 'declined'] as const;
export type ShareState = (typeof SHARE_STATES)[number];

/** 我和一条事件的关系：owner 我发布的、shared 别人分享给我且我接受了。 */
export type CalendarRelation = 'owner' | 'shared';

/** 参与者响应状态（iCalendar PARTSTAT 语义）。 */
export const RESPONSE_STATES = ['needs-action', 'accepted', 'tentative', 'declined'] as const;
export type ResponseState = (typeof RESPONSE_STATES)[number];

/** 数据库行（calendar_events）。 */
export interface EventRow {
  id: string;
  uid: string;
  title: string;
  description: string | null;
  location: string | null;
  start_at: number;
  end_at: number;
  all_day: number;
  timezone: string;
  organizer_id: string;
  response_state: string | null;
  rrule: string | null;
  status: string;
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  /** 0.5.0：分享令牌（仅发布者能取；唯一）。 */
  share_token: string | null;
  /** 0.5.0：被改期替换后的指针（指向新事件 id）。 */
  replaced_by: string | null;
}

/** 参与/订阅关系行（calendar_event_shares）。 */
export interface ShareRow {
  event_id: string;
  user_id: string;
  state: ShareState;
  invited_at: number;
  responded_at: number | null;
}

/** 变更流水行（calendar_event_changes）。 */
export interface ChangeRow {
  id: string;
  event_id: string;
  actor_id: string;
  actor_name: string | null;
  from_version: number;
  to_version: number;
  changed_fields: string;
  created_at: number;
}

/** 对外的日程形状（API 名）。 */
export interface CalendarEvent {
  id: string;
  uid: string;
  title: string;
  description: string | null;
  location: string | null;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  organizerId: string;
  responseState: ResponseState | null;
  rrule: string | null;
  status: EventStatus;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  /** 被改期替换成了哪条（null = 没被替换）。 */
  replacedBy: string | null;
}

/** 对外的变更形状（GET /api/events/changes 的元素）。 */
export interface EventChange {
  eventId: string;
  actorName: string;
  toVersion: number;
  changedFields: string[];
  createdAt: number;
}

/** 可编辑字段（PATCH 允许出现的业务字段，顺序即变更记录的排序依据）。 */
export const EDITABLE_FIELDS = [
  'title',
  'description',
  'location',
  'startAt',
  'endAt',
  'allDay',
  'timezone',
  'status',
  'responseState',
  'rrule',
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

/** 并发令牌字段：请求必须带，但不是可改字段。与删除侧同名，语义都是提交时的基准版本。 */
export const BASE_VERSION_FIELD = 'baseVersion';

/** 只读字段：出现在 PATCH 请求里直接 400。 */
export const READONLY_FIELDS = [
  'id',
  'uid',
  'organizerId',
  'createdAt',
  'updatedAt',
  'deletedAt',
] as const;

/** 错误体（400 带 field 指出是哪个字段挂了）。 */
export interface ApiError {
  error: string;
  field?: string;
}

/** 版本冲突体：必须带当前 event，前端直接拿来显示。 */
export interface VersionConflict extends ApiError {
  error: 'version_conflict';
  event: CalendarEvent;
  version: number;
}

/**
 * 整数列的取值归一：PG 的 BIGINT 经驱动回来是字符串（int8 超出 JS 安全整数范围才该走字符串，
 * 毫秒时间戳远在安全范围内），SQLite 回来是数字。这里统一成数字，避免下游拿到 "1797757200000"。
 */
export function toMs(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

/** 软删时间等可空列：null 保留 null。 */
export function toMsOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : toMs(value);
}

/** 把一行数据库记录映射成对外形状。 */
export function rowToEvent(row: EventRow): CalendarEvent {
  return {
    id: row.id,
    uid: row.uid,
    title: row.title,
    description: row.description,
    location: row.location,
    startAt: toMs(row.start_at),
    endAt: toMs(row.end_at),
    allDay: row.all_day !== 0,
    timezone: row.timezone,
    organizerId: row.organizer_id,
    responseState: (row.response_state as ResponseState | null) ?? null,
    rrule: row.rrule,
    status: row.status as EventStatus,
    version: toMs(row.version),
    createdAt: toMs(row.created_at),
    updatedAt: toMs(row.updated_at),
    deletedAt: toMsOrNull(row.deleted_at),
    replacedBy: row.replaced_by ?? null,
  };
}
