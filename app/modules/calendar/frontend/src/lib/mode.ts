// SPDX-License-Identifier: AGPL-3.0-only
import { ref } from 'vue'

/** 运行模式：显式环境变量优先；不写时 dev 探测壳握手（失败回落 mock 供联调），
 * 生产构建禁回落——握手失败就亮错误（评审 #2：生产包不得静默换假数据）。 */
export type Mode = 'mock' | 'live'

const flag = import.meta.env.VITE_USE_MOCK
export const MODE_LOCKED: Mode | null = flag === 'true' ? 'mock' : flag === 'false' ? 'live' : null

/** 生产构建（vite build）恒不允许 mock 兜底；dev 服务器保留探测回落。 */
export const MOCK_FALLBACK_ALLOWED = !import.meta.env.PROD

export const mode = ref<Mode>(MODE_LOCKED ?? 'mock')
export const isMock = (): boolean => mode.value === 'mock'
