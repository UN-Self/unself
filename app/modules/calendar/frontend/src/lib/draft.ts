// SPDX-License-Identifier: AGPL-3.0-only
import type { CalendarEvent } from '../../../src/types'
import { fromZonedInput } from './time'

/** 弹窗里的草稿形状：日期与时间都是本地输入框的字符串，提交前才换算成毫秒。 */
export interface Draft {
  title: string
  description: string
  location: string
  startDate: string
  startTime: string
  endDate: string
  endTime: string
  allDay: boolean
}

export const FIELD_LABELS: Record<string, string> = {
  title: '标题',
  description: '描述',
  location: '地点',
  startAt: '开始时间',
  endAt: '结束时间',
  allDay: '全天',
  timezone: '时区',
  status: '状态',
}

/** 草稿与「对方最新值」之间哪些字段不同——撞车面板据此列逐行对比。 */
export function draftDiff(draft: Draft, latest: CalendarEvent, timezone: string): string[] {
  const same = (left: string, right: string) => left.trim() === right.trim()
  const zoned = (ms: number) => new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(ms))

  const changed: string[] = []
  if (!same(draft.title, latest.title)) changed.push('title')
  if (!same(draft.description, latest.description ?? '')) changed.push('description')
  if (!same(draft.location, latest.location ?? '')) changed.push('location')
  if (draft.allDay !== latest.allDay) changed.push('allDay')
  if (draft.startDate !== zoned(latest.startAt).slice(0, 10) || (!draft.allDay && draft.startTime !== zoned(latest.startAt).slice(11, 16))) {
    changed.push('startAt')
  }
  if (draft.endDate !== zoned(latest.endAt).slice(0, 10) || (!draft.allDay && draft.endTime !== zoned(latest.endAt).slice(11, 16))) {
    changed.push('endAt')
  }
  return changed
}

/** 字段值翻成人看的文本。 */
export function displayValue(event: CalendarEvent, field: string): string {
  const zoned = (ms: number) => new Intl.DateTimeFormat('zh-CN', {
    timeZone: event.timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(new Date(ms))
  switch (field) {
    case 'title': return event.title
    case 'description': return event.description ?? '（空）'
    case 'location': return event.location ?? '（空）'
    case 'allDay': return event.allDay ? '全天' : '不设全天'
    case 'startAt': return zoned(event.startAt)
    case 'endAt': return zoned(event.endAt)
    case 'status': return event.status === 'confirmed' ? '已确认' : event.status === 'tentative' ? '待定' : '已取消'
    default: return '—'
  }
}

/** 草稿的一侧文本，用于「我填的」那一列。 */
export function draftValue(draft: Draft, field: string, timezone: string): string {
  switch (field) {
    case 'title': return draft.title
    case 'description': return draft.description.trim() || '（空）'
    case 'location': return draft.location.trim() || '（空）'
    case 'allDay': return draft.allDay ? '全天' : '不设全天'
    case 'startAt': return draft.allDay ? draft.startDate : `${draft.startDate} ${draft.startTime}`
    case 'endAt': return draft.allDay ? draft.endDate : `${draft.endDate} ${draft.endTime}`
    default: return '—'
  }
}

/** 草稿 → 提交载荷（新建与「保留我的」重试共用）。全天按整天落到该时区 00:00。 */
export function draftToPayload(draft: Draft, timezone: string): {
  title: string
  description: string | null
  location: string | null
  startAt: number
  endAt: number
  allDay: boolean
  timezone: string
} | null {
  const startAt = fromZonedInput(`${draft.startDate}T${draft.allDay ? '00:00' : draft.startTime}`, timezone)
  const endAt = fromZonedInput(`${draft.endDate}T${draft.allDay ? '00:00' : draft.endTime}`, timezone)
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) return null
  return {
    title: draft.title,
    description: draft.description.trim() ? draft.description : null,
    location: draft.location.trim() ? draft.location : null,
    startAt,
    endAt: draft.allDay ? (endAt <= startAt ? startAt + 86_400_000 : endAt + 86_400_000) : endAt,
    allDay: draft.allDay,
    timezone,
  }
}
