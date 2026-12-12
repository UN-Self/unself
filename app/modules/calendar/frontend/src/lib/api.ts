// SPDX-License-Identifier: AGPL-3.0-only
import type { CalendarEvent, EventStatus } from '../../../src/types'

import type { EventQueryParams, EventQueryResult } from './query-api'

/** 接口客户端：全部打模块后端，token 由握手注入。 */

/** 模块可能被壳挂在同域 /m/<id>/ 下，同域 iframe 里直接请求 /api 会落到 workbench，必须保留挂载前缀。 */
function apiBase(): string {
  const override = import.meta.env.VITE_API_BASE
  if (override) return override
  const mount = location.pathname.match(/^(\/m\/[^/]+)(?:\/|$)/)?.[1] ?? ''
  return `${mount}/api`
}

/** token 提供者：握手完成后由 App 注入，请求时拼 Bearer。 */
let getToken: (() => string | null) | null = null
export function setTokenProvider(provider: () => string | null): void {
  getToken = provider
}

function authHeaders(): Record<string, string> {
  const token = getToken?.()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/** 保存撞车：服务端回当前值，界面据此让用户选「用我的」还是「同意对方的」。 */
export class VersionConflictError extends Error {
  constructor(
    public readonly event: CalendarEvent,
    public readonly actorName: string | null = null,
  ) {
    super('version_conflict')
    this.name = 'VersionConflictError'
  }
}

/** 日程已不存在或已被删除：GET 收到 404 时抛这个错。 */
export class EventGoneError extends Error {
  constructor() {
    super('日程已不存在')
    this.name = 'EventGoneError'
  }
}

/** 登录过期：401 时抛这个错，界面提示重新登录。 */
export class AuthExpiredError extends Error {
  constructor() {
    super('登录已过期，请重新登录')
    this.name = 'AuthExpiredError'
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly field?: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function fetchEvent(id: string): Promise<CalendarEvent> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}`, {
    headers: authHeaders(),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (!res.ok) throw new ApiError('加载日程失败', res.status)
  const body = (await res.json()) as { event: CalendarEvent }
  return body.event
}

export interface EventInput {
  title: string
  description: string | null
  location: string | null
  startAt: number
  endAt: number
  allDay: boolean
  timezone: string
}

export interface EventPatch extends Partial<EventInput> {
  status?: EventStatus
  baseVersion: number
}

/** 新建：201 回完整日程。 */
export async function createEvent(input: EventInput): Promise<CalendarEvent> {
  const res = await fetch(`${apiBase()}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 400) {
    const body = (await res.json()) as { error?: string; field?: string }
    throw new ApiError('保存失败', res.status, body.error, body.field)
  }
  if (!res.ok) throw new ApiError('保存失败', res.status)
  const body = (await res.json()) as { event: CalendarEvent }
  return body.event
}

export async function patchEvent(id: string, patch: EventPatch): Promise<CalendarEvent> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(patch),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (res.status === 409) {
    const body = (await res.json()) as { event: CalendarEvent; actorName?: string | null }
    throw new VersionConflictError(body.event, body.actorName ?? null)
  }
  if (res.status === 400) {
    const body = (await res.json()) as { error?: string; field?: string }
    throw new ApiError('保存失败', res.status, body.error, body.field)
  }
  if (!res.ok) throw new ApiError('保存失败', res.status)
  const body = (await res.json()) as { event: CalendarEvent }
  return body.event
}

export async function deleteEvent(id: string, baseVersion: number): Promise<void> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ baseVersion }),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (res.status === 403) throw new ApiError('只有创建者可以删除', 403, 'forbidden')
  if (res.status === 409) {
    const body = (await res.json()) as { event: CalendarEvent; actorName?: string | null }
    throw new VersionConflictError(body.event, body.actorName ?? null)
  }
  if (!res.ok) throw new ApiError('删除失败', res.status)
}

export async function fetchEventOccurrences({ from, to, keyword }: EventQueryParams): Promise<EventQueryResult> {
  const params = new URLSearchParams({ from: String(from), to: String(to) })
  if (keyword) params.set('keyword', keyword)
  const res = await fetch(`${apiBase()}/events?${params}`, { headers: authHeaders() })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 400) {
    const body = await res.json().catch(() => null) as { error?: string } | null
    if (body?.error === 'too_many_events') throw new ApiError('日程超过 500 条，请缩小查询范围。', res.status)
  }
  if (!res.ok) throw new ApiError('查询日程失败', res.status)
  return (await res.json()) as EventQueryResult
}

async function requestFeedToken(method: 'POST' | 'DELETE'): Promise<Response> {
  const res = await fetch(`${apiBase()}/feed-token`, { method, headers: authHeaders() })
  if (res.status === 401) throw new AuthExpiredError()
  if (!res.ok) throw new ApiError('iCal 订阅操作失败', res.status)
  return res
}

export async function generateFeedUrl(): Promise<string> {
  // feedPath 相对模块根（api/feed/<token>.ics）。
  // 不是挂载前缀——dev 根挂载、CF /m/<id>/ 前缀挂载各不相同，外链基准一律取页面自己的
  const body = (await requestFeedToken('POST').then((r) => r.json())) as { feedPath?: string }
  const { feedPath } = body
  if (!feedPath || !/^api\/feed\/[a-f0-9]{64}\.ics$/.test(feedPath)) {
    throw new Error('订阅路径无效')
  }
  const mount = location.pathname.match(/^(\/m\/[^/]+)(?:\/|$)/)?.[1] ?? ''
  return `${location.origin}${mount}/${feedPath}`
}

export async function revokeFeedUrl(): Promise<void> {
  await requestFeedToken('DELETE')
}
