// SPDX-License-Identifier: AGPL-3.0-only
import type { CalendarEvent, EventStatus, ResponseState } from '../types';
import {
  EDITABLE_FIELDS,
  EVENT_STATUSES,
  MAX_TITLE_LENGTH,
  READONLY_FIELDS,
  RESPONSE_STATES,
  BASE_VERSION_FIELD,
  rowToEvent,
} from '../types';
import type { EventRow } from '../types';
import { RRule } from 'rrule';

/** 编辑请求校验（A-2）：只认 API 名不认列名，只读与未知字段一律拒绝，不做宽容处理。 */

/** 通过校验的补丁：只含请求里真的出现的字段，另带并发令牌。 */
export interface EventPatch {
  title?: string;
  description?: string | null;
  location?: string | null;
  startAt?: number;
  endAt?: number;
  allDay?: boolean;
  timezone?: string;
  status?: EventStatus;
  responseState?: ResponseState | null;
  rrule?: string | null;
  baseVersion: number;
}

/** API 名 → 数据库列名（校验通过后才转换，列名来自这里而不是用户输入）。 */
const COLUMN_OF: Record<keyof Omit<EventPatch, 'baseVersion'>, string> = {
  title: 'title',
  description: 'description',
  location: 'location',
  startAt: 'start_at',
  endAt: 'end_at',
  allDay: 'all_day',
  timezone: 'timezone',
  status: 'status',
  responseState: 'response_state',
  rrule: 'rrule',
};

/** 单列补丁（交给 SQL 拼接用的白名单列名）。 */
export interface ColumnPatch {
  column: string;
  value: string | number | null;
}

export type ValidateResult =
  | { ok: true; patch: EventPatch; columns: ColumnPatch[]; next: CalendarEvent; changedFields: string[] }
  | { ok: false; error: string; field?: string };

function fail(error: string, field?: string): ValidateResult {
  return field === undefined ? { ok: false, error } : { ok: false, error, field };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** IANA 时区名是否被运行环境认识（不认识的名字 Intl 会直接抛）。 */
function isValidTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value);
}

/** 校验写入规则，使用与查询展开相同的格式和解析器。
 * 不用 new RRule(parsed) 直接验：不带 dtstart 时 rrule 隐式补「现在」，UNTIL 早于现在会在构造时炸，
 * 与规则本身合不合法无关——结构字段不带 until/dtstart 单独验，UNTIL 只验 iCal 紧凑格式（RFC 5545：
 * DATE 或 UTC 时刻）。实测 rrule 2.8.1 放行 UNTIL=…Z，查询/订阅的 UNTIL 分支不再死代码（评审 #3）。 */
export function isValidRecurrence(value: string): boolean {
  if (!/^FREQ=[A-Z]+(?:;[A-Z]+=[A-Z0-9,+-]+)*$/i.test(value)) return false;
  try {
    const options = RRule.parseString(value);
    new RRule({
      freq: options.freq,
      interval: options.interval,
      count: options.count,
      wkst: options.wkst,
      byweekday: options.byweekday,
      bymonth: options.bymonth,
      bymonthday: options.bymonthday,
      byyearday: options.byyearday,
      byweekno: options.byweekno,
      byhour: options.byhour,
      byminute: options.byminute,
      bysecond: options.bysecond,
      byeaster: options.byeaster,
    });
    if (options.count != null && options.count < 1) return false;
    if (options.until) {
      const match = /(?:^|;)UNTIL=([^;]+)/i.exec(value);
      if (!match || !/^\d{8}(T\d{6}Z)?$/.test(match[1]!)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 校验 PATCH 请求体并合并出最终值：raw 不可信，base 已确认存在且未删除。 */
export function validatePatch(raw: unknown, base: EventRow): ValidateResult {
  if (!isPlainObject(raw)) {
    return fail('body_must_be_object');
  }

  // 并发令牌：0.5.0 起改事件 = 发一条新事件，不再按版本覆盖同一条；带了这个字段就照旧校形状，
  // 不带也行（前端新代码已不再发它）。
  const baseVersionRaw = BASE_VERSION_FIELD in raw ? raw[BASE_VERSION_FIELD] : 1;
  if (!isInteger(baseVersionRaw) || baseVersionRaw < 1) {
    return fail('baseVersion_invalid', BASE_VERSION_FIELD);
  }
  const baseVersion = baseVersionRaw;

  const baseEvent = rowToEvent(base);
  const allowed = new Set<string>([...EDITABLE_FIELDS, BASE_VERSION_FIELD]);

  for (const key of Object.keys(raw)) {
    if (READONLY_FIELDS.includes(key as (typeof READONLY_FIELDS)[number])) {
      return fail('readonly_field', key);
    }
    if (!allowed.has(key)) {
      return fail('unknown_field', key);
    }
  }

  const patch: EventPatch = { baseVersion };
  const columns: ColumnPatch[] = [];

  // title：1-200
  if ('title' in raw) {
    const value = raw.title;
    if (typeof value !== 'string') return fail('title_must_be_string', 'title');
    const trimmed = value.trim();
    if (trimmed.length < 1) return fail('title_required', 'title');
    if (trimmed.length > MAX_TITLE_LENGTH) return fail('title_too_long', 'title');
    patch.title = trimmed;
  }

  // description / location / rrule：字符串或 null
  for (const field of ['description', 'location', 'rrule'] as const) {
    if (!(field in raw)) continue;
    const value = raw[field];
    if (value !== null && typeof value !== 'string') {
      return fail(`${field}_must_be_string_or_null`, field);
    }
    if (field === 'rrule' && typeof value === 'string' && !isValidRecurrence(value)) {
      return fail('rrule_invalid', field);
    }
    patch[field] = value === null ? null : value;
  }

  if ('startAt' in raw) {
    const value = raw.startAt;
    if (!isInteger(value)) return fail('startAt_must_be_integer_ms', 'startAt');
    patch.startAt = value;
  }
  if ('endAt' in raw) {
    const value = raw.endAt;
    if (!isInteger(value)) return fail('endAt_must_be_integer_ms', 'endAt');
    patch.endAt = value;
  }
  if ('allDay' in raw) {
    const value = raw.allDay;
    if (typeof value !== 'boolean') return fail('allDay_must_be_boolean', 'allDay');
    patch.allDay = value;
  }
  if ('timezone' in raw) {
    const value = raw.timezone;
    if (typeof value !== 'string' || !isValidTimezone(value)) {
      return fail('timezone_invalid', 'timezone');
    }
    patch.timezone = value;
  }
  if ('status' in raw) {
    const value = raw.status;
    if (typeof value !== 'string' || !EVENT_STATUSES.includes(value as EventStatus)) {
      return fail('status_invalid', 'status');
    }
    // replaced 是系统在改期时写的标记，不接受从请求里人为设置
    if (value === 'replaced') return fail('status_invalid', 'status');
    patch.status = value as EventStatus;
  }
  if ('responseState' in raw) {
    const value = raw.responseState;
    if (value !== null) {
      if (typeof value !== 'string' || !RESPONSE_STATES.includes(value as ResponseState)) {
        return fail('responseState_invalid', 'responseState');
      }
    }
    patch.responseState = value === null ? null : (value as ResponseState);
  }

  // 至少改一个业务字段：只有 baseVersion 的请求没有意义，还会白写一条空变更记录
  const touched = EDITABLE_FIELDS.filter((field) => field in patch);
  if (touched.length === 0) {
    return fail('empty_patch');
  }

  // 跨字段规则：开始必须早于结束（以合并后的最终值为准，只改一端也要成立）
  const nextStartAt = patch.startAt ?? baseEvent.startAt;
  const nextEndAt = patch.endAt ?? baseEvent.endAt;
  if (nextStartAt >= nextEndAt) {
    return fail('start_must_be_before_end', patch.startAt !== undefined ? 'startAt' : 'endAt');
  }

  // 合并出最终值：被改动的字段覆盖到 base 上（?? null 不会把 false/0 变成 null）
  const next: CalendarEvent = { ...baseEvent };
  const merged = next as unknown as Record<string, unknown>;
  for (const field of touched) {
    merged[field] = patch[field] ?? null;
  }

  const changedFields = diffFields(baseEvent, next);

  // 业务字段真的没变：不写库、不写流水，直接回当前值（幂等）
  if (changedFields.length === 0) {
    return { ok: true, patch, columns: [], next: baseEvent, changedFields: [] };
  }

  for (const field of touched) {
    const column = COLUMN_OF[field];
    const value = toColumnValue(field, patch);
    columns.push({ column, value });
  }

  return { ok: true, patch, columns, next, changedFields };
}

export type DeleteValidateResult =
  | { ok: true; baseVersion: number }
  | { ok: false; error: string; field?: string };

function failDelete(error: string, field?: string): DeleteValidateResult {
  return field === undefined ? { ok: false, error } : { ok: false, error, field };
}

/** 校验 DELETE 请求体：只认 baseVersion，与 PATCH 一样不做宽容处理。 */
export function validateDelete(raw: unknown): DeleteValidateResult {
  if (!isPlainObject(raw)) {
    return failDelete('body_must_be_object');
  }
  for (const key of Object.keys(raw)) {
    if (key !== BASE_VERSION_FIELD) {
      return failDelete('unknown_field', key);
    }
  }
  if (!(BASE_VERSION_FIELD in raw)) {
    return failDelete('baseVersion_required', BASE_VERSION_FIELD);
  }
  const value = raw[BASE_VERSION_FIELD];
  if (!isInteger(value) || value < 1) {
    return failDelete('baseVersion_invalid', BASE_VERSION_FIELD);
  }
  return { ok: true, baseVersion: value };
}

/** API 值 → 列值（allDay 布尔转 0/1，其余原样）。 */
function toColumnValue(field: keyof Omit<EventPatch, 'baseVersion'>, patch: EventPatch): string | number | null {
  if (field === 'allDay') {
    return patch.allDay === true ? 1 : 0;
  }
  const value = patch[field];
  if (value === undefined) {
    return null;
  }
  return value as string | number | null;
}

/** 哪些 API 字段在两次值之间不同（空数组 = 无变化）。 */
export function diffFields(before: CalendarEvent, after: CalendarEvent): string[] {
  return EDITABLE_FIELDS.filter((field) => !sameValue(before[field], after[field]));
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export type CreateValidateResult =
  | {
      ok: true
      values: {
        title: string
        description: string | null
        location: string | null
        startAt: number
        endAt: number
        allDay: boolean
        timezone: string
        status: EventStatus
        responseState: ResponseState | null
        rrule: string | null
      }
    }
  | { ok: false; error: string; field?: string };

/**
 * 校验 POST 请求体（新建日程）。
 * 与 PATCH 同一套字段规则，差别是标题/开始/结束/时区必填，且这里没有并发令牌。
 * 不拦同时间段重叠：一个上午开两个会本来就是常态（#363 团队单一日历口径）。
 */
export function validateCreate(raw: unknown): CreateValidateResult {
  if (!isPlainObject(raw)) return fail('body_must_be_object') as CreateValidateResult;

  const allowed = new Set<string>(EDITABLE_FIELDS as readonly string[]);
  for (const key of Object.keys(raw)) {
    if (READONLY_FIELDS.includes(key as (typeof READONLY_FIELDS)[number])) {
      return fail('readonly_field', key) as CreateValidateResult;
    }
    if (!allowed.has(key)) return fail('unknown_field', key) as CreateValidateResult;
  }

  const title = raw.title;
  if (typeof title !== 'string') return fail('title_must_be_string', 'title') as CreateValidateResult;
  const trimmedTitle = title.trim();
  if (trimmedTitle.length < 1) return fail('title_required', 'title') as CreateValidateResult;
  if (trimmedTitle.length > MAX_TITLE_LENGTH) return fail('title_too_long', 'title') as CreateValidateResult;

  if (!isInteger(raw.startAt)) return fail('startAt_must_be_integer_ms', 'startAt') as CreateValidateResult;
  if (!isInteger(raw.endAt)) return fail('endAt_must_be_integer_ms', 'endAt') as CreateValidateResult;
  const startAt = raw.startAt as number;
  const endAt = raw.endAt as number;
  if (startAt >= endAt) return fail('start_must_be_before_end', 'startAt') as CreateValidateResult;

  const timezone = raw.timezone;
  if (typeof timezone !== 'string' || !isValidTimezone(timezone)) {
    return fail('timezone_invalid', 'timezone') as CreateValidateResult;
  }

  const allDay = raw.allDay ?? false;
  if (typeof allDay !== 'boolean') return fail('allDay_must_be_boolean', 'allDay') as CreateValidateResult;

  const optionalText = (field: 'description' | 'location' | 'rrule'): string | null | undefined => {
    if (!(field in raw)) return undefined;
    const value = raw[field];
    if (value === null) return null;
    if (typeof value !== 'string') return undefined;
    return value;
  };
  const description = optionalText('description');
  if ('description' in raw && description === undefined) {
    return fail('description_must_be_string_or_null', 'description') as CreateValidateResult;
  }
  const location = optionalText('location');
  if ('location' in raw && location === undefined) {
    return fail('location_must_be_string_or_null', 'location') as CreateValidateResult;
  }
  const rrule = optionalText('rrule');
  if ('rrule' in raw && rrule === undefined) {
    return fail('rrule_must_be_string_or_null', 'rrule') as CreateValidateResult;
  }
  if (typeof rrule === 'string' && !isValidRecurrence(rrule)) {
    return fail('rrule_invalid', 'rrule') as CreateValidateResult;
  }

  const status = raw.status ?? 'confirmed';
  if (typeof status !== 'string' || !EVENT_STATUSES.includes(status as EventStatus)) {
    return fail('status_invalid', 'status') as CreateValidateResult;
  }

  const responseState = raw.responseState ?? null;
  if (responseState !== null) {
    if (typeof responseState !== 'string' || !RESPONSE_STATES.includes(responseState as ResponseState)) {
      return fail('responseState_invalid', 'responseState') as CreateValidateResult;
    }
  }

  return {
    ok: true,
    values: {
      title: trimmedTitle,
      description: description ?? null,
      location: location ?? null,
      startAt,
      endAt,
      allDay,
      timezone,
      status: status as EventStatus,
      responseState: responseState as ResponseState | null,
      rrule: rrule ?? null,
    },
  };
}
