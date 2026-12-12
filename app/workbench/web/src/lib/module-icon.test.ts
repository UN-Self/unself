// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest'

import { moduleIconUrl, moduleInitial } from './module-icon'

describe('模块图标地址（#443 模块自带 favicon.svg）', () => {
  it('同源 /m/<id>/favicon.svg', () => {
    expect(moduleIconUrl('hello')).toBe('/m/hello/favicon.svg')
    expect(moduleIconUrl('calendar')).toBe('/m/calendar/favicon.svg')
  })

  it('id 走 encodeURIComponent 再拼路径', () => {
    expect(moduleIconUrl('a b/c')).toBe('/m/a%20b%2Fc/favicon.svg')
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
