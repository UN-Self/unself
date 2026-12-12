// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest'

import { moduleIconUrl, moduleInitial } from './module-icon'

describe('模块图标地址（#443 模块自带 favicon.svg，core 同源代理）', () => {
  it('拼 core 代理路径，不直连 /m/<id>/', () => {
    expect(moduleIconUrl('hello')).toBe('/api/modules/hello/icon')
    expect(moduleIconUrl('calendar')).toBe('/api/modules/calendar/icon')
  })

  it('id 走 encodeURIComponent 再拼路径', () => {
    expect(moduleIconUrl('a-b')).toBe('/api/modules/a-b/icon')
    expect(moduleIconUrl('a b')).toBe('/api/modules/a%20b/icon')
  })
})

describe('模块名首字回退', () => {
  it('取首字并转大写', () => {
    expect(moduleInitial('hello')).toBe('H')
    expect(moduleInitial('chat')).toBe('C')
  })

  it('空 id 回退占位符（不会是 emoji）', () => {
    expect(moduleInitial('')).toBe('?')
  })
})
