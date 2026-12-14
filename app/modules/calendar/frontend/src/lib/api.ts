// SPDX-License-Identifier: AGPL-3.0-only
import type { CalendarEvent as ContractEvent } from '../../../src/types'

/** 接口客户端：全部打模块后端，token 由握手注入。 */

/**
 * 日程形状：模块对外契约 + 本次新增的两处（改期替换链、replaced 状态）。
 * 只做类型投影，不 import 运行时——契约里还没有的字段在这里补出来。
 */
export type EventStatus = ContractEvent['status'] | 'replaced'

export type CalendarEvent = Omit<ContractEvent, 'status' | 'replacedBy'> & {
  status: EventStatus
  replacedBy?: string | null
}

/** 我发布的（owner）/ 别人分享给我且我已接受或待处理的（shared）。 */
export type EventRelation = 'owner' | 'shared'

/** 共享条目上「我的状态」；null = 还没表态。 */
export type ShareState = 'accepted' | 'pending' | 'declined' | null

/** 列表项：一条日程在某个时间段里的一次出现，附带共享与划线信息。 */
export interface CalendarItem {
  eventId: string
  occurrenceStartAt: number
  occurrenceEndAt: number
  relation: EventRelation
  shareState: ShareState
  /** 划线态：发布者删了 / 改期替换了 / 取消了。 */
  struck: boolean
  event: CalendarEvent
}

/** 我收到的待处理邀请。 */
export interface Invite {
  eventId: string
  title: string
  startAt: number
  endAt: number
  allDay: boolean
  timezone: string
  location: string | null
  organizerId: string
  sharedAt: number
}

/** 分享链接落地页看到的那条日程。 */
export interface InvitePreview {
  event: CalendarEvent
  organizerId: string
  myState: ShareState
}

export interface EventQueryParams {
  from: number
  to: number
  keyword?: string
}

export interface EventQueryResult {
  events: CalendarItem[]
}

/** 模块可能被壳挂在同域 /m/<id>/ 下，同域 iframe 里直接请求 /api 会落到 workbench，必须保留挂载前缀。 */
function apiBase(): string {
  const override = import.meta.env.VITE_API_BASE
  if (override) return override
  return `${mountPrefix()}/api`
}

export function mountPrefix(): string {
  return location.pathname.match(/^(\/m\/[^/]+)(?:\/|$)/)?.[1] ?? ''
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

async function readError(res: Response, fallback: string): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: string; field?: string } | null
  return new ApiError(fallback, res.status, body?.error, body?.field)
}

/** 参与人表态：待回应 / 已接受 / 已拒绝。 */
export type AttendeeState = 'pending' | 'accepted' | 'declined'

/** 参与人条目（名单全员可见）：发起者不在里面，他的身份看 event.organizerId。 */
export interface EventAttendee {
  userId: string
  state: AttendeeState
  invitedAt: number
  respondedAt: number | null
}

/** 详情：event 一定有，attendees 能看这条日程的人都拿得到（老版本后端可能不回）。 */
export interface EventDetail {
  event: CalendarEvent
  attendees?: EventAttendee[]
}

export async function fetchEvent(id: string): Promise<EventDetail> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}`, {
    headers: authHeaders(),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (!res.ok) throw new ApiError('加载日程失败', res.status)
  return (await res.json()) as EventDetail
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

export type EventPatch = Partial<EventInput>

/** 发布：201 新建，200 表示我日历里已有同一条（duplicate），都回同一个形状。 */
export async function createEvent(input: EventInput): Promise<{ event: CalendarEvent; duplicate: boolean }> {
  const res = await fetch(`${apiBase()}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(input),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 400) throw await readError(res, '保存失败')
  if (!res.ok) throw new ApiError('保存失败', res.status)
  const body = (await res.json()) as { event: CalendarEvent; duplicate?: boolean }
  return { event: body.event, duplicate: body.duplicate === true }
}

/** 改期：发布者这边等于再发一条新事件，旧那条变被替换（划线）。 */
export async function patchEvent(
  id: string,
  patch: EventPatch,
): Promise<{ event: CalendarEvent; previousId: string | null }> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(patch),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (res.status === 403) throw new ApiError('只有发布者可以改期', 403, 'forbidden')
  if (res.status === 400) throw await readError(res, '保存失败')
  if (!res.ok) throw new ApiError('保存失败', res.status)
  const body = (await res.json()) as { event: CalendarEvent; previousId?: string | null }
  return { event: body.event, previousId: body.previousId ?? null }
}

/** 删除：发布者删 → 我这边消失、收到的人变划线；接受者退出走 respondEventInvite('declined')，不再用删除摘关系。 */
export async function deleteEvent(id: string): Promise<{ detached: boolean }> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (res.status === 403) throw new ApiError('没有权限删除', 403, 'forbidden')
  if (!res.ok) throw new ApiError('删除失败', res.status)
  const body = (await res.json().catch(() => null)) as { detached?: boolean } | null
  return { detached: body?.detached === true }
}

export async function listEvents({ from, to, keyword }: EventQueryParams): Promise<EventQueryResult> {
  const params = new URLSearchParams({ from: String(from), to: String(to) })
  if (keyword) params.set('keyword', keyword)
  const res = await fetch(`${apiBase()}/events?${params}`, { headers: authHeaders() })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 400) {
    const error = await readError(res, '查询日程失败')
    if (error.code === 'too_many_events') throw new ApiError('日程超过 500 条，请缩小查询范围。', res.status)
  }
  if (!res.ok) throw new ApiError('查询日程失败', res.status)
  return (await res.json()) as EventQueryResult
}

/** 取分享链接：后端回相对路径 i/<token>，这里拼成可复制的完整地址。 */
export async function shareEvent(id: string): Promise<{ token: string; url: string }> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}/share`, {
    method: 'POST',
    headers: authHeaders(),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 403) throw new ApiError('只有发布者可以分享', 403, 'forbidden')
  if (!res.ok) throw new ApiError('取分享链接失败', res.status)
  const body = (await res.json()) as { path?: string }
  const token = body.path?.match(/i\/([^/?#]+)$/)?.[1]
  if (!token) throw new ApiError('分享路径无效', res.status)
  return { token, url: `${location.origin}${mountPrefix()}/i/${token}` }
}

/** 按 userId 邀请，落到对方那边是一条待同意。 */
export async function inviteEvent(id: string, userId: string): Promise<ShareState> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(id)}/invite`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ userId }),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 403) throw new ApiError('只有发布者可以邀请', 403, 'forbidden')
  if (res.status === 400) throw await readError(res, '邀请失败')
  if (!res.ok) throw new ApiError('邀请失败', res.status)
  const body = (await res.json()) as { state?: ShareState }
  return body.state ?? 'pending'
}

/** 摘掉某个参与人：发布者把人从这条日程上摘掉（行不存在也当成功，摘两次和摘一次一样）。 */
export async function removeAttendee(id: string, userId: string): Promise<void> {
  const res = await fetch(
    `${apiBase()}/events/${encodeURIComponent(id)}/attendees/${encodeURIComponent(userId)}`,
    { method: 'DELETE', headers: authHeaders() },
  )
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (!res.ok) throw new ApiError('移除参与人失败', res.status)
}

/** 我收到的待处理邀请。 */
export async function listInvites(): Promise<Invite[]> {
  const res = await fetch(`${apiBase()}/invites`, { headers: authHeaders() })
  if (res.status === 401) throw new AuthExpiredError()
  if (!res.ok) throw new ApiError('加载邀请失败', res.status)
  const body = (await res.json()) as { invites?: Invite[] }
  return body.invites ?? []
}

/** 分享链接落地页：按 token 读这条日程与我在这条上的状态。 */
export async function getInvite(token: string): Promise<InvitePreview> {
  const res = await fetch(`${apiBase()}/i/${encodeURIComponent(token)}`, { headers: authHeaders() })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (!res.ok) throw new ApiError('加载分享日程失败', res.status)
  return (await res.json()) as InvitePreview
}

/** 回应站内邀请：按事件 id（日历列表里的待同意条目走这条，不依赖分享令牌）。 */
export async function respondEventInvite(
  eventId: string,
  state: 'accepted' | 'declined',
): Promise<'accepted' | 'declined'> {
  const res = await fetch(`${apiBase()}/events/${encodeURIComponent(eventId)}/respond`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ state }),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (res.status === 400) throw await readError(res, '回应邀请失败')
  if (!res.ok) throw new ApiError('回应邀请失败', res.status)
  const body = (await res.json()) as { state?: 'accepted' | 'declined' }
  return body.state ?? state
}

/** 回应分享链接进来的邀请：按令牌。 */
export async function respondInvite(token: string, state: 'accepted' | 'declined'): Promise<'accepted' | 'declined'> {
  const res = await fetch(`${apiBase()}/i/${encodeURIComponent(token)}/respond`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ state }),
  })
  if (res.status === 401) throw new AuthExpiredError()
  if (res.status === 404) throw new EventGoneError()
  if (!res.ok) throw new ApiError('回应邀请失败', res.status)
  const body = (await res.json()) as { state?: 'accepted' | 'declined' }
  return body.state ?? state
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
  return `${location.origin}${mountPrefix()}/${feedPath}`
}

export async function revokeFeedUrl(): Promise<void> {
  await requestFeedToken('DELETE')
}
