// SPDX-License-Identifier: AGPL-3.0-only
import { ref } from 'vue'
import type { EventChange } from '../../../src/types'
import { AuthExpiredError, fetchChanges } from './api'

/** 其它日程的变更计数：先累计给界面提示，做列表时再改成按需拉取。 */
const pendingCount = ref(0)

/**
 * 变更流按操作触发拉取：进页面、切回可见、保存后、点刷新各拉一次。
 * 不设定时器：CF 按请求计费，挂机轮询的账单随页面数线性涨；冲突兜底在 409，正确性不依赖轮询。
 */
export function useEventChanges(options: {
  eventId: string
  getVersion: () => number
  onHit: (change: EventChange) => void
  onAuthExpired: () => void
}) {
  const cursor = ref(0)
  const latestByEvent = new Map<string, number>()

  async function refresh(): Promise<void> {
    try {
      const { changes, cursor: next } = await fetchChanges(cursor.value)
      cursor.value = next
      for (const change of changes) {
        // 去重：同一 event 只提示版本最大的那条
        const seen = latestByEvent.get(change.eventId) ?? 0
        if (change.toVersion <= seen) continue
        latestByEvent.set(change.eventId, change.toVersion)
        // 其它日程的变更只计数，做列表时改为直接消费
        if (change.eventId !== options.eventId) {
          pendingCount.value += 1
          continue
        }
        // 自己保存产生的变更，版本号不比本地新，不提示（等价于 excludeEventId 的目的）
        if (change.toVersion <= options.getVersion()) continue
        options.onHit(change)
      }
    } catch (err) {
      // 401 交给界面提示，其余错误（网络抖动、5xx）忽略，下次操作再试
      if (err instanceof AuthExpiredError) options.onAuthExpired()
    }
  }

  return { refresh, pendingCount }
}
