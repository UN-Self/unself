// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 共享面板 HTTP 边界：成员管理与文档级 access。
 *
 * 契约真值：issue #448（路由表见 `app/modules/docs/src/routes.ts`）：
 * - `GET    /api/docs/:id/members`          → 成员列表（含 editor / viewer）
 * - `PUT    /api/docs/:id/members/:userId`  → 加人/改角色，体 `{ role }`
 * - `DELETE /api/docs/:id/members/:userId`  → 移除成员
 * - `PUT    /api/docs/:id/access`           → 文档级三档共享，体 `{ access }`
 * - `GET    /api/users?q=&limit=`           → 目录搜索
 *
 * 兼容后端当前返回形状（数组 / `{ members }`，`{ id, access }` / `{ document }`），
 * 避免前端与已落地的 D16 字段错位。
 */
import { DocsApiError } from './docs-api'
import type { AccessLevel, MemberRole } from './docs-types'

/** 成员行（不含 owner；owner 由文档 ownerId 判定）。displayName 是可选展示字段。 */
export interface DocMember {
  userId: string
  role: MemberRole
  displayName?: string | null
}

/** 目录搜索返回的用户投影。 */
export interface ShareUser {
  userId: string
  displayName: string | null
  avatarUrl: string | null
}

export interface ShareApi {
  listMembers(docId: string): Promise<DocMember[]>
  setMember(docId: string, userId: string, role: MemberRole): Promise<DocMember>
  removeMember(docId: string, userId: string): Promise<boolean>
  setAccess(docId: string, access: AccessLevel): Promise<AccessLevel>
  searchUsers(q: string, limit?: number): Promise<ShareUser[]>
}

export interface HttpShareApiOptions {
  /** 接口地址前缀，默认 `'.'`（相对当前页面）；理由见 docs-api.ts。 */
  baseUrl?: string
  /** 从壳拿到的短时模块 token（aud=docs）。 */
  getToken: () => string | null
}

function authHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== null && token !== '') headers.authorization = `Bearer ${token}`
  return headers
}

async function readErrorCode(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json()
    if (typeof body === 'object' && body !== null && 'error' in body) {
      const code = (body as { error: unknown }).error
      if (typeof code === 'string') return code
    }
  } catch {
    // 非 JSON 响应：落到兜底码
  }
  return 'unknown'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAccessLevel(value: unknown): value is AccessLevel {
  return value === 'private' || value === 'read_all' || value === 'edit_all'
}

function isMemberRole(value: unknown): value is MemberRole {
  return value === 'editor' || value === 'viewer'
}

function parseMembers(body: unknown): DocMember[] {
  const raw = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.members) ? body.members : []
  const members: DocMember[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.userId !== 'string' || !isMemberRole(item.role)) continue
    members.push({
      userId: item.userId,
      role: item.role,
      ...(typeof item.displayName === 'string' ? { displayName: item.displayName } : {}),
    })
  }
  return members
}

function parseMember(body: unknown, fallbackUserId: string, fallbackRole: MemberRole): DocMember {
  const candidate = isRecord(body) && isRecord(body.member) ? body.member : body
  if (isRecord(candidate) && typeof candidate.userId === 'string' && isMemberRole(candidate.role)) {
    return {
      userId: candidate.userId,
      role: candidate.role,
      ...(typeof candidate.displayName === 'string' ? { displayName: candidate.displayName } : {}),
    }
  }
  return { userId: fallbackUserId, role: fallbackRole }
}

function parseAccessLevel(body: unknown, fallback: AccessLevel): AccessLevel {
  if (isAccessLevel(body)) return body
  if (isRecord(body)) {
    if (isRecord(body.document) && isAccessLevel(body.document.access)) return body.document.access
    if (isAccessLevel(body.access)) return body.access
  }
  return fallback
}

export function createHttpShareApi(options: HttpShareApiOptions): ShareApi {
  const base = options.baseUrl ?? '.'

  function docPath(docId: string): string {
    return `${base}/api/docs/${encodeURIComponent(docId)}`
  }

  return {
    async listMembers(docId: string): Promise<DocMember[]> {
      const response = await fetch(`${docPath(docId)}/members`, {
        method: 'GET',
        headers: authHeaders(options.getToken()),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
      return parseMembers(await response.json())
    },

    async setMember(docId: string, userId: string, role: MemberRole): Promise<DocMember> {
      const response = await fetch(`${docPath(docId)}/members/${encodeURIComponent(userId)}`, {
        method: 'PUT',
        headers: authHeaders(options.getToken()),
        body: JSON.stringify({ role }),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
      return parseMember(await response.json(), userId, role)
    },

    async removeMember(docId: string, userId: string): Promise<boolean> {
      const response = await fetch(`${docPath(docId)}/members/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: authHeaders(options.getToken()),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
      if (response.status === 204) return true
      try {
        const body: unknown = await response.json()
        if (isRecord(body) && typeof body.removed === 'boolean') return body.removed
      } catch {
        // 空响应按成功处理（幂等删除）
      }
      return true
    },

    async setAccess(docId: string, access: AccessLevel): Promise<AccessLevel> {
      const response = await fetch(`${docPath(docId)}/access`, {
        method: 'PUT',
        headers: authHeaders(options.getToken()),
        body: JSON.stringify({ access }),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
      return parseAccessLevel(await response.json(), access)
    },

    async searchUsers(q: string, limit = 20): Promise<ShareUser[]> {
      const url = `${base}/api/users?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(String(limit))}`
      const response = await fetch(url, {
        method: 'GET',
        headers: authHeaders(options.getToken()),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
      const body = (await response.json()) as { users?: unknown }
      const raw = Array.isArray(body.users) ? body.users : []
      const users: ShareUser[] = []
      for (const item of raw) {
        if (!isRecord(item) || typeof item.userId !== 'string') continue
        users.push({
          userId: item.userId,
          displayName: typeof item.displayName === 'string' ? item.displayName : null,
          avatarUrl: typeof item.avatarUrl === 'string' ? item.avatarUrl : null,
        })
      }
      return users
    },
  }
}

// 错误码翻译复用 docs-types.ts 的 errorText；SharePanel 再按共享场景细化。
export { DocsApiError }
