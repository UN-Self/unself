// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 壳侧模块桥（#12，§5.2 握手；§6.5.5 通道 B 主题下发）：
 * ① iframe 内 SDK 发 {type:'ready'}（origin 校验 = 模块 entry origin）
 * ② 壳 postMessage {type:'tokens', tokens} 给 iframe（通道 B：SDK 写入 :root）
 * ③ 壳调 POST /api/modules/:id/token（会话鉴权，#3）
 * ④ 壳 postMessage {type:'token', token} 给 iframe（targetOrigin = 模块 origin）
 * ⑤ 真正销毁 iframe 前发 {type:'before-unmount'}，等 {type:'unmount-ok'|'unmount-cancel'}（§8）
 * 模块 SDK（#8）静默续期时重发 ready，本桥再次走 ②③④；
 * 通道 B 只在模块引 SDK 时生效（通道 A 直注覆盖不用 SDK 的手写页）。
 */
import { fetchModuleToken, type ApiError } from './token-api'
import { SdkMessageSchema, type ThemeTokens } from '@unself/contracts'

export interface BridgeHandle {
  detach: () => void
  /** 主题变化时更新令牌并立即向该帧重发通道 B 消息（#446 常驻帧）。 */
  updateTokens: (tokens: ThemeTokens) => void
  /** 真正销毁 iframe 前询问模块：2000ms 超时或 unmount-ok → 'ok'，unmount-cancel → 'cancel'。 */
  requestUnmount: () => Promise<'ok' | 'cancel'>
}

/** 卸载前确认超时（§8）：超时无回应按允许卸载（ok）处理。 */
export const UNMOUNT_TIMEOUT_MS = 2000

/** 挂载桥：监听该 iframe 的 ready 并供 token。返回句柄用于卸载。 */
export function attachModuleBridge(options: {
  iframe: HTMLIFrameElement
  moduleId: string
  /** iframe 内容的 origin（同域路径 → 实例 origin；第三方 → 其域名）。 */
  frameOrigin: string
  /** 通道 B（§6.5.5）下发的主题令牌：ready 后先于 token 投递。 */
  tokens: ThemeTokens
  /** token 下发失败/超时回调（显示异常卡）。 */
  onError?: (error: ApiError | Error) => void
  /** token 成功下发回调（可用于清除超时状态）。 */
  onToken?: () => void
}): BridgeHandle {
  let detached = false
  let currentTokens = options.tokens
  let pendingUnmount: {
    resolve: (result: 'ok' | 'cancel') => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  function settleUnmount(result: 'ok' | 'cancel'): void {
    if (pendingUnmount === null) return
    const { resolve, timer } = pendingUnmount
    pendingUnmount = null
    clearTimeout(timer)
    resolve(result)
  }

  function postTokens(): void {
    options.iframe.contentWindow?.postMessage(
      { type: 'tokens', tokens: currentTokens },
      options.frameOrigin,
    )
  }

  const onMessage = async (event: MessageEvent) => {
    if (detached || event.origin !== options.frameOrigin) return
    if (event.source !== options.iframe.contentWindow) return
    const parsed = SdkMessageSchema.safeParse(event.data)
    if (!parsed.success) return
    if (parsed.data.type === 'unmount-ok') {
      settleUnmount('ok')
      return
    }
    if (parsed.data.type === 'unmount-cancel') {
      settleUnmount('cancel')
      return
    }
    if (parsed.data.type !== 'ready') return

    try {
      // 通道 B（§6.5.5）：主题先于 token 投递——token 接口失败也不阻断主题生效
      postTokens()
      const issued = await fetchModuleToken(options.moduleId)
      if (detached) return
      options.iframe.contentWindow?.postMessage(
        { type: 'token', token: issued.token },
        options.frameOrigin,
      )
      options.onToken?.()
    } catch (err) {
      options.onError?.(err as ApiError)
    }
  }

  window.addEventListener('message', onMessage)
  return {
    updateTokens: (tokens: ThemeTokens) => {
      if (detached) return
      currentTokens = tokens
      postTokens()
    },
    requestUnmount: () => {
      if (detached) return Promise.resolve('ok')
      // 已有未决请求先按允许卸载收口，避免旧 resolver 永久悬空
      settleUnmount('ok')
      return new Promise<'ok' | 'cancel'>((resolve) => {
        const timer = setTimeout(() => settleUnmount('ok'), UNMOUNT_TIMEOUT_MS)
        pendingUnmount = { resolve, timer }
        options.iframe.contentWindow?.postMessage(
          { type: 'before-unmount' },
          options.frameOrigin,
        )
      })
    },
    detach: () => {
      detached = true
      settleUnmount('ok')
      window.removeEventListener('message', onMessage)
    },
  }
}

/** 解析 frame origin：同域路径 → 当前 origin；绝对 URL → 其 origin；坏值 null。 */
export function frameOriginFor(entry: string | null | undefined, baseURL?: string): string | null {
  if (!entry) return null
  try {
    const base = baseURL ?? globalThis.location?.origin
    if (!base) return null
    const url = new URL(entry, base)
    return url.origin
  } catch {
    return null
  }
}
