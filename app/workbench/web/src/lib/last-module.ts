// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 壳侧「上次所在模块」本地记录（#446）：版本化 key，存储不可用时静默降级。
 * 'workspace'（工作台视图）不记；读取优先由 lib/landing.ts 的纯函数裁决。
 */

/** 版本前缀 + 壳作用域，避免未来结构变化误读旧值。 */
export const LAST_MODULE_STORAGE_KEY = 'unself.v1.shell.lastModule'

export function readLastModuleId(): string | null {
  try {
    const value = globalThis.localStorage?.getItem(LAST_MODULE_STORAGE_KEY)
    if (!value || value === 'workspace') return null
    return value
  } catch {
    return null
  }
}

export function rememberLastModuleId(moduleId: string): void {
  if (!moduleId || moduleId === 'workspace') return
  try {
    globalThis.localStorage?.setItem(LAST_MODULE_STORAGE_KEY, moduleId)
  } catch {
    // 私密模式/配额满：记不住不影响本次使用
  }
}
