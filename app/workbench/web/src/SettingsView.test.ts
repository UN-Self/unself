// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import SettingsView from './SettingsView.vue'

interface StoredAppPassword {
  id: string
  description: string
  createdAt: string | null
}

interface SetupOptions {
  authenticated?: boolean
  avatarUploadEnabled?: boolean
  mailEnabled?: boolean
  noMailbox?: boolean
  initialAppPasswords?: StoredAppPassword[]
}

const APP_PASSWORD_PATH = '/api/me/app-password'
const APP_PASSWORD_GUIDE_PATH = '/app-password'

async function setup(options: SetupOptions = {}) {
  const {
    authenticated = true,
    avatarUploadEnabled = true,
    mailEnabled = true,
    noMailbox = false,
    initialAppPasswords = [],
  } = options
  const user = { id: 'u1', name: '旧名字', avatarUrl: '', issuer: 'builtin', sub: 'u1', role: 'user' }
  let fail = false
  const writes: Array<{ path: string; method: string; body: unknown }> = []
  const appPasswords = [...initialAppPasswords]
  const secret = 'app_' + 'x'.repeat(40)
  const appPasswordFetch = vi.fn(async (path: string, method: string, init?: RequestInit) => {
    if (method === 'GET') {
      if (noMailbox) return Response.json({ error: '你还没有工作邮箱' }, { status: 404 })
      return Response.json({ appPasswords: appPasswords.map(item => ({ ...item, expiresAt: null })) })
    }
    writes.push({ path, method, body: init?.body })
    if (method === 'POST') {
      const payload = JSON.parse(init!.body as string) as { description: string }
      const item: StoredAppPassword = {
        id: 'ap1',
        description: payload.description,
        createdAt: '2026-01-02T03:04:05Z',
      }
      appPasswords.push(item)
      return Response.json({ ...item, secret })
    }
    if (method === 'DELETE') {
      const id = path.split('/').pop()
      const index = appPasswords.findIndex(item => item.id === id)
      if (index >= 0) appPasswords.splice(index, 1)
      return Response.json({ ok: true })
    }
    return Response.json({ error: '未知请求' }, { status: 400 })
  })
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (!authenticated) return Response.json({ error: '请登录' }, { status: 401 })
    if (path.includes(APP_PASSWORD_PATH)) return appPasswordFetch(path, method, init)
    if (method !== 'GET') {
      writes.push({ path, method, body: init?.body })
      if (fail) return Response.json({ error: '保存失败，请重试' }, { status: 503 })
      if (method === 'PATCH') { user.name = JSON.parse(init!.body as string).name; return Response.json({ name: user.name }) }
      user.avatarUrl = method === 'PUT' ? 'https://team.example/api/avatars/test.png' : ''
      return Response.json({ avatarUrl: user.avatarUrl })
    }
    return Response.json({ authenticated: true, user, mailEnabled, avatarUploadEnabled })
  }))
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/settings', component: SettingsView },
    { path: '/login', component: { template: '<div />' } },
    { path: '/', component: { template: '<div />' } },
    { path: APP_PASSWORD_GUIDE_PATH, component: { template: '<div />' } },
  ] })
  await router.push('/settings')
  await router.isReady()
  const wrapper = mount(SettingsView, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router, writes, failSave: () => { fail = true }, secret }
}
afterEach(() => { vi.unstubAllGlobals() })

describe('成员个人设置', () => {
  it('保存昵称、上传及移除头像都走 Core，保存结果可见', async () => {
    const { wrapper, writes } = await setup()
    await wrapper.find('input[name="display-name"]').setValue('新名字')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(writes[0]).toMatchObject({ path: '/api/me', method: 'PATCH', body: JSON.stringify({ name: '新名字' }) })
    expect(wrapper.find('[role="status"]').text()).toBe('昵称已保存')
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()
    const file = new File(['image'], 'avatar.png', { type: 'image/png' })
    const input = wrapper.find('input[type="file"]')
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    await flushPromises()
    expect(writes[1]).toMatchObject({ path: '/api/me/avatar', method: 'PUT', body: file })
    expect(wrapper.find('img').attributes('src')).toBe('https://team.example/api/avatars/test.png')
    await wrapper.findAll('button').find(b => b.text() === '移除')!.trigger('click')
    await flushPromises()
    expect(writes[2]).toMatchObject({ path: '/api/me/avatar', method: 'DELETE' })
    expect(wrapper.find('img').exists()).toBe(false)
    wrapper.unmount()
  })
  it('头像存储未配置时不渲染上传/移除按钮、提示行与文件输入，仍显示头像占位', async () => {
    const { wrapper } = await setup({ avatarUploadEnabled: false })
    expect(wrapper.find('.profile-avatar-actions').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('更换头像')
    expect(wrapper.findAll('button').some(b => b.text() === '移除')).toBe(false)
    expect(wrapper.find('input[type="file"]').exists()).toBe(false)
    expect(wrapper.find('.u-avatar').exists()).toBe(true)
    expect(wrapper.find('.u-avatar').text()).toBe('旧')
    wrapper.unmount()
  })
  it('失败时保留输入并允许重试，未登录直接访问设置转到登录页', async () => {
    const { wrapper, failSave } = await setup()
    failSave()
    await wrapper.find('input[name="display-name"]').setValue('未保存')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toContain('保存失败')
    expect((wrapper.find('input[name="display-name"]').element as HTMLInputElement).value).toBe('未保存')
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
    const anonymous = await setup({ authenticated: false })
    expect(anonymous.router.currentRoute.value.path).toBe('/login')
    expect(anonymous.router.currentRoute.value.query.next).toBe('/settings')
    anonymous.wrapper.unmount()
  })
})

describe('邮件应用密码区块', () => {
  it('列表为空时显示空态文案，引导页链接仍在 DOM 里', async () => {
    const { wrapper } = await setup()
    expect(wrapper.text()).toContain('还没有应用密码')
    expect(wrapper.find(`a[href="${APP_PASSWORD_GUIDE_PATH}"]`).exists()).toBe(true)
    wrapper.unmount()
  })

  it('创建后明文只显示一次，保存确认后从页面消失并出现在列表', async () => {
    const { wrapper, writes, secret } = await setup()
    await wrapper.find(`input[name="app-password-description"]`).setValue('Thunderbird')
    const form = wrapper.findAll('form').find(f => f.find(`input[name="app-password-description"]`).exists())!
    await form.trigger('submit')
    await flushPromises()
    expect(writes).toContainEqual({
      path: APP_PASSWORD_PATH,
      method: 'POST',
      body: JSON.stringify({ description: 'Thunderbird' }),
    })
    expect(wrapper.text()).toContain(secret)
    expect(wrapper.text()).toContain('唯一一次显示')
    await wrapper.findAll('button').find(b => b.text() === '我已保存')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain(secret)
    expect(wrapper.text()).toContain('Thunderbird')
    wrapper.unmount()
  })

  it('删除需站内弹层确认，确认后发出 DELETE 并刷新列表', async () => {
    const { wrapper, writes } = await setup({
      initialAppPasswords: [{ id: 'ap1', description: '旧客户端', createdAt: null }],
    })
    await wrapper.findAll('button').find(b => b.text() === '删除')!.trigger('click')
    await flushPromises()
    const dialog = wrapper.find('[role="dialog"]')
    expect(dialog.exists()).toBe(true)
    expect(dialog.text()).toContain('删除应用密码')
    await dialog.findAll('button').find(b => b.text() === '删除')!.trigger('click')
    await flushPromises()
    expect(writes.some(w => w.method === 'DELETE' && w.path.includes('ap1'))).toBe(true)
    expect(wrapper.text()).toContain('还没有应用密码')
    expect(wrapper.text()).not.toContain('旧客户端')
    wrapper.unmount()
  })

  it('还没有工作邮箱时显示说明且不渲染创建表单', async () => {
    const { wrapper } = await setup({ noMailbox: true })
    expect(wrapper.text()).toContain('还没有工作邮箱')
    expect(wrapper.find(`input[name="app-password-description"]`).exists()).toBe(false)
    wrapper.unmount()
  })

  it('邮件能力关闭时不渲染应用密码区块', async () => {
    const { wrapper } = await setup({ mailEnabled: false })
    expect(wrapper.text()).not.toContain('应用密码')
    expect(wrapper.find(`input[name="app-password-description"]`).exists()).toBe(false)
    wrapper.unmount()
  })
})
