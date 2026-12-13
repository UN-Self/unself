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
