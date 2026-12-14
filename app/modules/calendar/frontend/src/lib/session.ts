// SPDX-License-Identifier: AGPL-3.0-only
import { createModuleApi, createModuleSDK, decodeJwtPayload, resolveShellOrigin } from '@unself/sdk'
import type { ModuleSDK } from '@unself/sdk'

/** 成员目录项（对拍 core `GET /api/module-api/acl/members`）：只够选人用，不带邮箱/角色。 */
export interface DirectoryMember {
  id: string
  displayName: string | null
  avatarUrl: string | null
}

/** 日历 SDK 会话：ready 握手拿 token 后静默续期，token 只存内存。 */
export interface CalendarSession {
  sdk: ModuleSDK
  getToken(): string | null
  /** 当前登录用户的 core 身份（claims.sub；未握手为空字符串）。 */
  getUserId(): string
  handshake(timeoutMs?: number): Promise<void>
  /** 成员名单（core 的 acl 目录：active 成员，含自己，按显示名过滤）。 */
  listMembers(keyword?: string): Promise<DirectoryMember[]>
  dispose(): void
}

const HANDSHAKE_TIMEOUT_MS = 15_000

/** 解码 claims 里的 sub 当前用户 id；拿不到或格式坏了都给空串，不抛。 */
function userIdFromToken(token: string | null): string {
  if (!token) return ''
  try {
    const payload = decodeJwtPayload(token) as { sub?: unknown }
    return typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub : ''
  } catch {
    return ''
  }
}

export function createCalendarSession(): CalendarSession {
  const shellOrigin = resolveShellOrigin()
  const sdk = createModuleSDK({
    moduleId: 'calendar',
    coreOrigin: shellOrigin,
  })

  let latestToken: string | null = null
  let waiter: ((token: string) => void) | null = null

  // 模块 → core 的通道（决策 #63）：同样只带内存里的模块 token，基准是壳的 origin。
  // 拿不到壳 origin（既无祖先也无 meta）就不建这个客户端——名单功能会走「没匹配到」。
  const coreApi = shellOrigin
    ? createModuleApi({
        coreOrigin: shellOrigin,
        getToken: () => latestToken ?? undefined,
      })
    : null

  const adopt = (token: string): void => {
    latestToken = token
    waiter?.(token)
    waiter = null
  }

  sdk.ready()
  void sdk.waitForToken().then(adopt).catch(() => {
    /* 配置错误由 handshake 超时统一兑成人话错误 */
  })

  const handshake = (timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<void> =>
    new Promise((resolve, reject) => {
      if (latestToken !== null) {
        // 首 token 已到：补启动续期循环
        sdk.startTokenLoop(latestToken, adopt)
        resolve()
        return
      }
      const timer = setTimeout(() => {
        waiter = null
        reject(new Error('连接超时：未能从平台取得身份令牌'))
      }, timeoutMs)
      waiter = (token) => {
        clearTimeout(timer)
        // 首 token 到手：启动静默续期循环
        sdk.startTokenLoop(token, adopt)
        resolve()
      }
    })

  return {
    sdk,
    getToken: () => latestToken,
    getUserId: () => userIdFromToken(latestToken),
    async listMembers(keyword = ''): Promise<DirectoryMember[]> {
      if (!coreApi) return []
      const query = keyword.trim() ? `?keyword=${encodeURIComponent(keyword.trim())}` : ''
      const res = await coreApi.request(`/api/module-api/acl/members${query}`)
      if (!res.ok) {
        throw new Error(res.status === 403 ? '没有读取成员名单的权限' : '读取成员名单失败')
      }
      const body = (await res.json()) as { members?: DirectoryMember[] }
      return body.members ?? []
    },
    handshake,
    dispose: () => {
      waiter = null
      sdk.stopTokenLoop()
    },
  }
}
