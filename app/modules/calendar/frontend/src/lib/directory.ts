// SPDX-License-Identifier: AGPL-3.0-only
import type { DirectoryMember } from './session'

/**
 * 成员名录的注入点：名单来自 core 的成员目录（模块面 acl），只有会话拿得到模块 token，
 * 所以由 App 在握手后把会话里的实现塞进来——组件不直接碰 SDK。
 */
let provider: ((keyword: string) => Promise<DirectoryMember[]>) | null = null

export function setMemberProvider(fn: (keyword: string) => Promise<DirectoryMember[]>): void {
  provider = fn
}

/** 拉可选成员；未注入（握手还没完成）时给空名单，界面按「没匹配到」显示。 */
export async function listMembers(keyword = ''): Promise<DirectoryMember[]> {
  if (!provider) return []
  return provider(keyword)
}

export type { DirectoryMember }

/** 自己的 core 身份：同样由 App 握手后注入，组件不直接碰 SDK。 */
let selfId: (() => string) | null = null

export function setSelfIdProvider(fn: () => string): void {
  selfId = fn
}

/** 当前用户 id；未注入或未握手完成时为空串（此时选人框不额外过滤）。 */
export function currentUserId(): string {
  return selfId?.() ?? ''
}
