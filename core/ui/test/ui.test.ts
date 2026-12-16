// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { mount } from '@vue/test-utils'

import { UButton, UCard, UErrorCard, UDrawCheck, UField, UInput, USkeleton, USwitch } from '../src/index'

/**
 * 基元测试（#60 测试标准执行 · 两问检验）：
 * 1. 故意改坏行为会红吗？
 * 2. 重构实现但行为不变，它要改吗？
 *
 * 断言分层：
 * - 用户交互行为（输入/点击/错误动画触发复位）= mount 真渲染后驱动事件，断状态与事件；
 * - 渲染输出契约（原生元素形态、label↔input 配对、表单默认语义、aria 状态）=
 *   SSR 输出即用户可见面（属性是行为载体：type="button" 防误提交、aria-busy 防连点）；
 * - 类名只在「基元对样式表的公开接口」位置断言（变体/尺寸/错误令牌），
 *   token 粒度不断言精确全串；CSS 级联后的视觉结果由主会话浏览器走查（docs/testing.md 职责边界）。
 */

describe('UInput 用户输入行为', () => {
  it('敲字 → 发出 update:modelValue（输入框的模型回写）', async () => {
    const wrapper = mount(UInput, { props: { modelValue: '', label: '关键词' } })
    await wrapper.find('input').setValue('unself')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['unself'])
  })
})

describe('UInput 错误抖动行为（beUI 语义：#60 死变量修复的正例）', () => {
  it('错误从无到有 → 抖动启动；animationend → 停止', async () => {
    const wrapper = mount(UInput)
    const input = wrapper.find('input')
    expect(input.classes()).not.toContain('u-input-shake')

    // 错误出现瞬间：抖动被触发（用户看到输入框晃动）
    await wrapper.setProps({ error: '不能为空' })
    expect(input.classes()).toContain('u-input-shake')

    // 动画自然结束（animationend）：抖动标记复位
    await input.element.dispatchEvent(new Event('animationend'))
    expect(input.classes()).not.toContain('u-input-shake')
  })

  it('错误清除立即复位；错误再次出现 → 重新抖动（动画可重放，不是一次性残留）', async () => {
    const wrapper = mount(UInput)
    const input = wrapper.find('input')

    await wrapper.setProps({ error: '第一条错误' })
    expect(input.classes()).toContain('u-input-shake')

    // 错误清除：即使动画未完也复位（下次错误必须能重新触发）
    await wrapper.setProps({ error: false })
    expect(input.classes()).not.toContain('u-input-shake')

    // 同一输入框第二次错误：再次抖动（防止「清不掉」的残留覆盖新错误）
    await wrapper.setProps({ error: '第二条错误' })
    expect(input.classes()).toContain('u-input-shake')
    await input.element.dispatchEvent(new Event('animationend'))
    expect(input.classes()).not.toContain('u-input-shake')
  })
})

describe('UErrorCard 详情/重试交互', () => {
  it('点「技术详情」→ 展开显示详情、aria-expanded=true；再点 → 收起', async () => {
    const wrapper = mount(UErrorCard, {
      props: { title: '同步失败', detail: 'stack trace', requestId: 'req-7a1' },
    })

    const toggle = wrapper.find('.u-error-toggle')
    const detailArea = () => wrapper.find('.u-error-detail')

    // 初始折叠：详情不可见（用户看不到堆栈）
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(detailArea().exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(detailArea().text()).toContain('stack trace')

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(detailArea().exists()).toBe(false)
  })

  it('点「重试」→ 发出 retry 事件（宿主据以重载）', async () => {
    const wrapper = mount(UErrorCard, {
      props: { title: '同步失败', retryLabel: '重新加载' },
    })
    await wrapper.find('.u-error-retry').trigger('click')
    expect(wrapper.emitted('retry')).toHaveLength(1)
  })
})

describe('UButton 加载与禁用（用户可见：不可交互 = 行为）', () => {
  it('loading → 按钮带 aria-busy 且 disabled（加载中不可再点）', async () => {
    const wrapper = mount(UButton, { props: { loading: true } })
    const btn = wrapper.find('button')
    expect(btn.attributes('aria-busy')).toBe('true')
    expect(btn.attributes('disabled')).toBeDefined()
  })

  it('disabled → 点击不产生 click（浏览器原生禁用语义）', async () => {
    const onClick = vi.fn()
    const wrapper = mount(UButton, { props: { disabled: true }, attrs: { onClick } })
    wrapper.find('button').element.click()
    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('USkeleton / UCard 输出契约（props → 渲染结果）', () => {
  it('USkeleton：lines 决定行数；shortenLast=false 无末行缩短；加载语义 aria-busy', () => {
    const three = mount(USkeleton, { props: { lines: 3 } })
    expect(three.find('[role="status"]').attributes('aria-busy')).toBe('true')
    expect(three.findAll('.u-skeleton-line')).toHaveLength(3)
    expect(three.findAll('.u-skeleton-line-short')).toHaveLength(1)

    const noShort = mount(USkeleton, { props: { lines: 2, shortenLast: false } })
    expect(noShort.findAll('.u-skeleton-line')).toHaveLength(2)
    expect(noShort.findAll('.u-skeleton-line-short')).toHaveLength(0)
  })

  it('UCard：slot 内容呈现；padding 变体令牌随之切换', () => {
    const md = mount(UCard, { slots: { default: '卡片内容' } })
    expect(md.text()).toContain('卡片内容')
    expect(md.find('.u-card').classes()).toContain('u-card-md')

    const none = mount(UCard, { props: { padding: 'none' } })
    expect(none.find('.u-card').classes()).toContain('u-card-none')
  })
})

describe('UDrawCheck 成功勾描画（#307 ②状态叙事）', () => {
  it('圆底与描画勾同时在场（终态图标的用户可见面）；组件可复用（两处 done 态共享一份实现）', () => {
    const wrapper = mount(UDrawCheck, { props: { size: 28 } })
    expect(wrapper.find('.u-draw-check-ring').exists()).toBe(true)
    expect(wrapper.find('.u-draw-check-tick').exists()).toBe(true)
    expect(wrapper.find('[role="img"]').attributes('aria-label')).toBe('完成')
  })
})

describe('UErrorCard 正文对比度与入场动效（#307 B 轨证据 + ②状态叙事）', () => {
  it('正文 message 用 text 色令牌类（danger-soft 底上 3.9:1 不足，修复后 14.5:1）', () => {
    const wrapper = mount(UErrorCard, { props: { title: '失败', message: '服务暂时不可用' } })
    // 正文色值断言（主题包渲染后可解析）：message 段落带 u-error-message 类，
    // 颜色由样式表提供——这里守住「类在」这一公开接口，色值由 tokens 守卫链兜底
    const message = wrapper.find('.u-error-message')
    expect(message.exists()).toBe(true)
    expect(message.text()).toBe('服务暂时不可用')
  })

  it('入场动画类在根元素上（描画/滑入叙事的挂载点）', () => {
    const wrapper = mount(UErrorCard, { props: { title: '失败' } })
    expect(wrapper.find('.u-error').classes()).toContain('u-error-enter')
  })
})

describe('UCard 交互态输出契约（#307 基础反馈层）', () => {
  it('默认静态卡：不带 interactive 类（表单大卡不参与悬浮动效）', () => {
    const wrapper = mount(UCard, { slots: { default: '内容' } })
    expect(wrapper.find('.u-card').classes()).not.toContain('u-card-interactive')
  })

  it('interactive 卡：带 interactive 类（样式表据此启用悬浮浮起；类名 = 基元公开接口）', () => {
    const wrapper = mount(UCard, { props: { interactive: true }, slots: { default: '内容' } })
    expect(wrapper.find('.u-card').classes()).toContain('u-card-interactive')
  })
})

describe('USwitch 开关交互（行为层：事件 = 唯一切换通道）', () => {
  it('click → emit [true]；再次 click → 回 [false]', async () => {
    const wrapper = mount(USwitch, { props: { modelValue: false } })
    const btn = wrapper.find('button')

    await btn.trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([[true]])

    await wrapper.setProps({ modelValue: true })
    await btn.trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([[true], [false]])
  })

  it('keydown Space 与 Enter 各恰好切换一次（显式 preventDefault 防原生 click 二次触发）', async () => {
    const wrapper = mount(USwitch, { props: { modelValue: false } })
    const btn = wrapper.find('button')

    await btn.trigger('keydown', { key: ' ' })
    expect(wrapper.emitted('update:modelValue')).toEqual([[true]])

    await wrapper.setProps({ modelValue: true })
    await btn.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('update:modelValue')).toEqual([[true], [false]])
  })

  it('disabled → click 与 keydown 都不 emit，且 button 带原生 disabled', async () => {
    const wrapper = mount(USwitch, { props: { modelValue: false, disabled: true } })
    const btn = wrapper.find('button')
    expect(btn.attributes('disabled')).toBeDefined()

    await btn.trigger('click')
    await btn.trigger('keydown', { key: ' ' })
    await btn.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('类名 u-switch-on/off 随状态切换（基元对样式表的公开接口）', async () => {
    const wrapper = mount(USwitch, { props: { modelValue: false } })
    const btn = wrapper.find('button')
    expect(btn.classes()).toContain('u-switch-off')
    expect(btn.classes()).not.toContain('u-switch-on')

    await wrapper.setProps({ modelValue: true })
    expect(btn.classes()).toContain('u-switch-on')
    expect(btn.classes()).not.toContain('u-switch-off')
  })
})

describe('SSR 渲染契约（渲染输出 = 用户可见面）', () => {
  it('UButton 默认：真实 button 元素 + type="button"（表单内不误触提交）+ slot 文案可见', async () => {
    const html = await renderToString(
      createSSRApp({ render: () => h(UButton, null, () => '提交') }),
    )
    expect(html).toMatch(/<button[^>]*type="button"/)
    expect(html).toContain('提交')
  })

  it('UButton variant 变体令牌（样式契约：类名 = 基元对样式表的公开接口，视觉由走查覆盖）', async () => {
    const outline = await renderToString(
      createSSRApp({ render: () => h(UButton, { variant: 'outline' }, () => '边框') }),
    )
    // token 粒度：不断言精确 class 全串，容忍顺序/追加
    expect(outline).toContain('u-btn')
    expect(outline).toContain('u-btn-outline')
    expect(outline).toContain('u-btn-md')
  })

  it('UInput：label for 与 input id 配对（表单契约）；type/placeholder 透传；错误=aria-invalid + 文案', async () => {
    const ok = await renderToString(
      createSSRApp({ render: () => h(UInput, { label: '邮箱', type: 'email', placeholder: 'you@example.com' }) }),
    )
    const forMatch = /<label[^>]*\bfor="([^"]+)"/.exec(ok)
    expect(forMatch).not.toBeNull()
    expect(ok).toContain(`id="${forMatch![1]}"`)
    expect(ok).toContain('type="email"')
    expect(ok).toContain('placeholder="you@example.com"')

    const err = await renderToString(
      createSSRApp({ render: () => h(UInput, { label: '关键词', error: '不能为空' }) }),
    )
    expect(err).toContain('aria-invalid="true"')
    expect(err).toContain('不能为空')
  })

  it('UErrorCard：title 与「请求编号：<requestId>」可见（用户看得到的人话 + 追踪码）', async () => {
    const html = await renderToString(
      createSSRApp({ render: () => h(UErrorCard, { title: '同步失败', requestId: 'req-7a1' }) }),
    )
    expect(html).toContain('同步失败')
    expect(html).toContain('请求编号：req-7a1')
  })

  it('USwitch：role=switch + type=button + aria-checked 反映 modelValue；on/off 类名随状态切换', async () => {
    const off = await renderToString(
      createSSRApp({ render: () => h(USwitch, { modelValue: false }) }),
    )
    expect(off).toMatch(/<button[^>]*type="button"/)
    expect(off).toContain('role="switch"')
    expect(off).toContain('aria-checked="false"')
    expect(off).toContain('u-switch-off')
    expect(off).not.toContain('u-switch-on')

    const on = await renderToString(
      createSSRApp({ render: () => h(USwitch, { modelValue: true }) }),
    )
    expect(on).toContain('aria-checked="true"')
    expect(on).toContain('u-switch-on')
    expect(on).not.toContain('u-switch-off')
  })
})

describe('UInput 可选能力（#445：hint / readonly / multiline / leading 插槽）', () => {
  it('hint 传了就渲染独立提示行；不传不渲染；aria-describedby 指向 hint', async () => {
    const withHint = mount(UInput, { props: { hint: '最多 32 个字符' } })
    expect(withHint.find('.u-field-hint-row').exists()).toBe(true)
    expect(withHint.find('.u-field-hint').text()).toBe('最多 32 个字符')
    expect(withHint.find('input').attributes('aria-describedby')).toBe('v-0-hint')

    const withoutHint = mount(UInput)
    expect(withoutHint.find('.u-field-hint-row').exists()).toBe(false)
    expect(withoutHint.find('.u-field-hint').exists()).toBe(false)
    expect(withoutHint.find('input').attributes('aria-describedby')).toBeUndefined()
  })

  it('error 与 hint 同时存在：错误文案优先显示，提示行保留占位不跳动', async () => {
    const wrapper = mount(UInput, { props: { hint: '提示', error: '不能为空', reserveErrorLine: true } })
    expect(wrapper.find('.u-field-error').text()).toBe('不能为空')
    expect(wrapper.find('.u-field-hint-row').exists()).toBe(true)
    expect(wrapper.find('.u-field-hint').exists()).toBe(false)
    expect(wrapper.find('input').attributes('aria-describedby')).toBe('v-0-error')

    await wrapper.setProps({ error: false })
    expect(wrapper.find('.u-field-hint').text()).toBe('提示')
    expect(wrapper.find('input').attributes('aria-describedby')).toBe('v-0-hint')
  })

  it('readonly 透传原生 readonly；不传不出现 readonly 属性', () => {
    const ro = mount(UInput, { props: { readonly: true } })
    expect(ro.find('input').attributes('readonly')).toBeDefined()
    const plain = mount(UInput)
    expect(plain.find('input').attributes('readonly')).toBeUndefined()
  })

  it('multiline 渲染 textarea（沿用 .u-input + .u-input-textarea）并透传 rows；默认仍为 input', async () => {
    const multi = mount(UInput, { props: { multiline: true, rows: 4, modelValue: '第一行' } })
    expect(multi.find('input').exists()).toBe(false)
    const ta = multi.find('textarea')
    expect(ta.exists()).toBe(true)
    expect(ta.classes()).toContain('u-input')
    expect(ta.classes()).toContain('u-input-textarea')
    expect(ta.attributes('rows')).toBe('4')
    expect((ta.element as HTMLTextAreaElement).value).toBe('第一行')
    await ta.setValue('改过')
    expect(multi.emitted('update:modelValue')?.at(-1)).toEqual(['改过'])

    const plain = mount(UInput)
    expect(plain.find('textarea').exists()).toBe(false)
    expect(plain.find('input').exists()).toBe(true)
  })

  it('leading 插槽：传了渲染在控件左侧；不传不渲染包装与前导节点', () => {
    const withLeading = mount(UInput, {
      props: { label: '站点' },
      slots: { leading: '<span class="lead-icon">@</span>' },
    })
    expect(withLeading.find('.u-input-with-leading').exists()).toBe(true)
    expect(withLeading.find('.u-input-leading .lead-icon').text()).toBe('@')
    const html = withLeading.html()
    expect(html.indexOf('u-input-leading')).toBeLessThan(html.indexOf('<input'))

    const withoutLeading = mount(UInput, { props: { label: '站点' } })
    expect(withoutLeading.find('.u-input-with-leading').exists()).toBe(false)
    expect(withoutLeading.find('.u-input-leading').exists()).toBe(false)
  })
})

describe('UField（标签 + 任意控件插槽 + 稳定提示/错误行，类名与 UInput 同族）', () => {
  it('label 关联 for、required 星标、默认插槽控件可见', () => {
    const wrapper = mount(UField, {
      props: { label: '域名', for: 'domain', required: true },
      slots: { default: '<input id="domain" class="custom-control">' },
    })
    expect(wrapper.find('.u-field-label').text()).toContain('域名')
    expect(wrapper.find('.u-field-label').attributes('for')).toBe('domain')
    expect(wrapper.find('.u-field-required').exists()).toBe(true)
    expect(wrapper.find('.custom-control').exists()).toBe(true)
  })

  it('hint 渲染为独立行；不传不渲染；error 优先于 hint 且保留占位', async () => {
    const withHint = mount(UField, { props: { hint: '支持子域名', label: '域名' } })
    expect(withHint.find('.u-field-hint').text()).toBe('支持子域名')
    expect(withHint.find('.u-field-error-row').exists()).toBe(true)

    const noHint = mount(UField)
    expect(noHint.find('.u-field-hint-row').exists()).toBe(false)

    const both = mount(UField, {
      props: { hint: '支持子域名', error: '域名不合法', reserveLine: true },
    })
    expect(both.find('.u-field-error').text()).toBe('域名不合法')
    expect(both.find('.u-field-error').attributes('role')).toBe('alert')
    expect(both.find('.u-field-error-row-reserved').exists()).toBe(true)
    expect(both.find('.u-field-hint-row').exists()).toBe(true)
    expect(both.find('.u-field-hint').exists()).toBe(false)
  })
})
