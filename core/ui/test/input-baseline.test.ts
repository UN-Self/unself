// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'

import { UInput } from '../src/index'

/**
 * #445/#441 第一步：新增属性全部可选，不传时渲染与改动前一致。
 * 基线守卫方式：固定字符串来自改动前（main 6a3fac2）input.vue 的 SSR 输出，
 * 归一化只剥两样非结构噪声——scoped data-v 哈希（随文件内容变化）与注水注释 `<!---->`。
 * 说明：不传 hint 时模板多一个 `v-if="hint"` 的 `<!---->` 条件注释，DOM 元素/属性/顺序不变；
 * 选择接受该注释而不加始终渲染的提示行容器，避免改变旧调用方的布局节点。
 */
describe('UInput 基线渲染守卫（不传新属性与旧版一致）', () => {
  const normalize = (html: string) =>
    html.replace(/ data-v-[a-f0-9]+/g, '').replace(/<!--[\s\S]*?-->/g, '')

  const cases: Array<[string, Record<string, unknown>, string]> = [
    [
      '无属性',
      {},
      '<div class="u-field"><input id="v-0" class="u-input" type="text" value=""><div class="u-field-error-row"></div></div>',
    ],
    [
      'label + placeholder',
      { label: '邮箱', type: 'email', placeholder: 'you@example.com' },
      '<div class="u-field"><label for="v-0" class="u-field-label">邮箱</label><input id="v-0" class="u-input" type="email" value="" placeholder="you@example.com"><div class="u-field-error-row"></div></div>',
    ],
    [
      'error 字符串 + reserveErrorLine + required',
      { label: '关键词', error: '不能为空', reserveErrorLine: true, required: true },
      '<div class="u-field"><label for="v-0" class="u-field-label">关键词<span class="u-field-required" aria-hidden="true">*</span></label><input id="v-0" class="u-input-error u-input" type="text" value="" required aria-invalid="true" aria-describedby="v-0-error"><div class="u-field-error-row-reserved"><p id="v-0-error" role="alert" class="u-field-error">不能为空</p></div></div>',
    ],
    [
      'name + autocomplete + disabled',
      { name: 'q', autocomplete: 'off', disabled: true },
      '<div class="u-field"><input id="v-0" class="u-input" type="text" value="" autocomplete="off" disabled name="q"><div class="u-field-error-row"></div></div>',
    ],
  ]

  for (const [name, props, expected] of cases) {
    it(`基线一致：${name}`, async () => {
      const html = await renderToString(createSSRApp({ render: () => h(UInput, props) }))
      expect(normalize(html)).toBe(expected)
    })
  }
})
