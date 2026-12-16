// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 工作台壳侧 UI 偏好（#444）：桌面左栏折叠状态存 localStorage，默认展开。
 * 版本化 key；存储不可用时静默降级为默认值。
 */

export const SIDEBAR_COLLAPSED_STORAGE_KEY = '{{SECRET_3agvdzxu}}'

const COLLAPSED = 'collapsed'
const EXPANDED = 'expanded'

export function readSidebarCollapsed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === COLLAPSED
  } catch {
    return false
  }
}

export function writeSidebarCollapsed(collapsed: boolean): void {
  try {
    globalThis.localStorage?.setItem(
      SIDEBAR_COLLAPSED_STORAGE_KEY,
      collapsed ? COLLAPSED : EXPANDED,
    )
  } catch {
    // 私密模式/配额满：记不住不影响本次使用
  }
}
