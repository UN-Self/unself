// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 客户端 ↔ 契约对拍：不看实现，只看「发出去的请求」和「进来的响应怎么被解释」。
 * D5 真后端上线那天，这组用例就是接线的验收单——路径/方法/字段名/409 解析，
 * 错一处这里先红，而不是联调时才发现。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DocsApiError, createHttpDocsApi } from '../src/lib/docs-api'
import { createHttpCommentsApi } from '../src/lib/docs-comments-api'
import { createHttpShareApi } from '../src/lib/docs-share-api'
import type { Doc } from '../src/lib/docs-types'

const DOC: Doc = {
  id: 'doc_1',
  title: '标题',
  content: '正文',
  ownerId: 'u_1',
  version: 3,
  createdAt: '2026-11-17T10:00:00.000Z',
  updatedAt: '2026-11-17T10:00:00.000Z',
  role: 'owner',
}

interface ResponseLike {
  ok: boolean
  status: number
  json: () => Promise<unknown>
}

interface FetchCall {
  url: string
  init?: RequestInit
}

let calls: FetchCall[] = []

/** 挂一个假 fetch；jsdom 不提供网络，所有响应走内存。 */
function stubFetch(handler: (url: string, init?: RequestInit) => ResponseLike): void {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ url, init })
      return handler(url, init)
    }),
  )
}

function json(status: number, body: unknown): ResponseLike {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('GET /api/docs/:id', () => {
  it('路径正确，Bearer 头随 token 走', async () => {
    stubFetch(() => json(200, DOC))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    await api.getDoc('doc_1')

    const call = calls[0]!
    expect(call.url).toBe('./api/docs/doc_1')
    expect((call.init?.headers as Record<string, string>).authorization).toBe('Bearer tok_1')
    expect((call.init?.headers as Record<string, string>)['content-type']).toBe('application/json')
  })

  it('没有 token 就不带 authorization 头（壳握手没好也能开发）', async () => {
    stubFetch(() => json(200, DOC))
    const api = createHttpDocsApi({ getToken: () => null })
    await api.getDoc('doc_1')

    const headers = calls[0]!.init?.headers as Record<string, string>
    expect(headers.authorization).toBeUndefined()
  })

  it('id 里的特殊字符要转义', async () => {
    stubFetch(() => json(200, DOC))
    const api = createHttpDocsApi({ getToken: () => null })
    await api.getDoc('a/b c?d')

    expect(calls[0]!.url).toBe('./api/docs/a%2Fb%20c%3Fd')
  })

  it('baseUrl 只做前缀拼接', async () => {
    stubFetch(() => json(200, DOC))
    const api = createHttpDocsApi({ baseUrl: '/proxy', getToken: () => null })
    await api.getDoc('doc_1')

    expect(calls[0]!.url).toBe('/proxy/api/docs/doc_1')
  })

  it('401 缺 token → 抛对应错误码', async () => {
    stubFetch(() => json(401, { error: 'missing_bearer_token' }))
    const api = createHttpDocsApi({ getToken: () => null })
    await expect(api.getDoc('doc_1')).rejects.toMatchObject({
      code: 'missing_bearer_token',
      status: 401,
    })
  })

  it('404（不存在 / 已软删）→ not_found', async () => {
    stubFetch(() => json(404, { error: 'not_found' }))
    const api = createHttpDocsApi({ getToken: () => 't' })
    await expect(api.getDoc('nope')).rejects.toMatchObject({ code: 'not_found', status: 404 })
  })
})

describe('PUT /api/docs/:id（保存）', () => {
  const REQUEST = { id: 'doc_1', title: '新标题', content: '新正文', baseVersion: 3 }

  it('PUT 方法 + 请求体字段名与契约一致', async () => {
    stubFetch(() => json(200, { ...DOC, title: '新标题', content: '新正文', version: 4 }))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    await api.saveDoc(REQUEST)

    const init = calls[0]!.init!
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({
      title: '新标题',
      content: '新正文',
      baseVersion: 3,
    })
  })

  it('200 → 正常返回新行', async () => {
    const saved = { ...DOC, title: '新标题', version: 4 }
    stubFetch(() => json(200, saved))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    const result = await api.saveDoc(REQUEST)

    expect(result).toEqual({ ok: true, doc: saved })
  })

  it('409 带 current → 作为正常返回交给状态机，不抛异常', async () => {
    const current = { ...DOC, content: '服务端内容', version: 9 }
    stubFetch(() => json(409, { error: 'version_conflict', current }))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    const result = await api.saveDoc(REQUEST)

    expect(result).toEqual({ ok: false, reason: 'conflict', current })
  })

  it('409 但 current 缺失 → 视为后端违约，抛错（不许静默丢冲突信息）', async () => {
    stubFetch(() => json(409, { error: 'version_conflict' }))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    await expect(api.saveDoc(REQUEST)).rejects.toMatchObject({
      code: 'version_conflict',
      status: 409,
    })
  })

  it('403 viewer 写入 → forbidden', async () => {
    stubFetch(() => json(403, { error: 'forbidden' }))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    await expect(api.saveDoc(REQUEST)).rejects.toBeInstanceOf(DocsApiError)
    await expect(api.saveDoc(REQUEST)).rejects.toMatchObject({ code: 'forbidden', status: 403 })
  })

  it('错误体不是 JSON → 兜底 unknown，不炸界面', async () => {
    stubFetch(() => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('bad gateway html')
      },
    }))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    await expect(api.saveDoc(REQUEST)).rejects.toMatchObject({ code: 'unknown', status: 502 })
  })
})

describe('POST /api/docs（D19 幂等新建）', () => {
  const CREATE = { id: 'client-uuid-1', title: '未命名文档', content: '' }

  it('POST 路径 + 请求体带稳定客户端 id', async () => {
    stubFetch(() => json(201, { ...DOC, id: 'client-uuid-1', version: 1 }))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    await api.createDoc(CREATE)

    const init = calls[0]!.init!
    expect(calls[0]!.url).toBe('./api/docs')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      id: 'client-uuid-1',
      title: '未命名文档',
      content: '',
    })
  })

  it('201 首次创建 → 返回文档行', async () => {
    const created = { ...DOC, id: 'client-uuid-1', version: 1 }
    stubFetch(() => json(201, created))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    expect(await api.createDoc(CREATE)).toEqual(created)
  })

  it('200 幂等命中 → 正常返回现有行，不抛', async () => {
    const existing = { ...DOC, id: 'client-uuid-1', version: 5 }
    stubFetch(() => json(200, existing))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    expect(await api.createDoc(CREATE)).toEqual(existing)
  })

  it('409 同 id 不同 owner → version_conflict', async () => {
    stubFetch(() => json(409, { error: 'version_conflict' }))
    const api = createHttpDocsApi({ getToken: () => 'tok_1' })
    await expect(api.createDoc(CREATE)).rejects.toMatchObject({
      code: 'version_conflict',
      status: 409,
    })
  })
})

describe('评论端点（D18 官方契约）', () => {
  const COMMENT = {
    id: 'c_1',
    docId: 'doc_1',
    authorId: 'u_2',
    authorName: '某人',
    body: '评论正文',
    createdAt: '2026-12-11T10:00:00.000Z',
    deletedAt: null,
  }

  it('列表：GET /api/docs/:id/comments，解析 items', async () => {
    stubFetch(() => json(200, { items: [COMMENT] }))
    const api = createHttpCommentsApi({ getToken: () => 'tok_1' })
    const list = await api.listComments('doc_1')

    expect(calls[0]!.url).toBe('./api/docs/doc_1/comments')
    expect(list).toHaveLength(1)
    expect(list[0]!.authorId).toBe('u_2')
  })

  it('发表：POST 同一路径，体是 { body }', async () => {
    stubFetch(() => json(201, COMMENT))
    const api = createHttpCommentsApi({ getToken: () => 'tok_1' })
    await api.addComment('doc_1', '评论正文')

    const init = calls[0]!.init!
    expect(calls[0]!.url).toBe('./api/docs/doc_1/comments')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ body: '评论正文' })
  })

  it('删除：DELETE /api/docs/:id/comments/:cid', async () => {
    stubFetch(() => json(204, {}))
    const api = createHttpCommentsApi({ getToken: () => 'tok_1' })
    await api.deleteComment('doc_1', 'c/1')

    expect(calls[0]!.url).toBe('./api/docs/doc_1/comments/c%2F1')
    expect(calls[0]!.init!.method).toBe('DELETE')
  })

  it('软删行带 deletedAt 原样返回（占位由界面渲染）', async () => {
    stubFetch(() => json(200, { items: [{ ...COMMENT, deletedAt: '2026-12-11T11:00:00.000Z' }] }))
    const api = createHttpCommentsApi({ getToken: () => 'tok_1' })
    const list = await api.listComments('doc_1')
    expect(list[0]!.deletedAt).toBe('2026-12-11T11:00:00.000Z')
  })

  it('403 删别人的评论（非作者非 owner）→ forbidden', async () => {
    stubFetch(() => json(403, { error: 'forbidden' }))
    const api = createHttpCommentsApi({ getToken: () => 'tok_1' })
    await expect(api.deleteComment('doc_1', 'c_1')).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
    })
  })
})


describe('共享端点（成员 / access / 目录搜索）', () => {
  it('成员列表：GET /api/docs/:id/members，解析数组与 { members } 两种形状', async () => {
    stubFetch(() => json(200, [{ userId: 'u_2', role: 'editor' }]))
    const api = createHttpShareApi({ getToken: () => 'tok_1' })
    const direct = await api.listMembers('doc/1')

    expect(calls[0]!.url).toBe('./api/docs/doc%2F1/members')
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe('Bearer tok_1')
    expect(direct).toEqual([{ userId: 'u_2', role: 'editor' }])

    stubFetch(() => json(200, { members: [{ userId: 'u_3', role: 'viewer' }] }))
    const wrapped = await api.listMembers('doc_1')
    expect(wrapped).toEqual([{ userId: 'u_3', role: 'viewer' }])
  })

  it('加人/改角色：PUT /api/docs/:id/members/:userId，体是 { role }', async () => {
    stubFetch(() => json(200, { userId: 'u/2', role: 'editor' }))
    const api = createHttpShareApi({ getToken: () => 'tok_1' })
    const member = await api.setMember('doc_1', 'u/2', 'editor')

    const init = calls[0]!.init!
    expect(calls[0]!.url).toBe('./api/docs/doc_1/members/u%2F2')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ role: 'editor' })
    expect(member).toEqual({ userId: 'u/2', role: 'editor' })

    stubFetch(() => json(200, { member: { userId: 'u_3', role: 'viewer' } }))
    expect(await api.setMember('doc_1', 'u_3', 'viewer')).toEqual({ userId: 'u_3', role: 'viewer' })
  })

  it('移除成员：DELETE 同路径，解析 removed', async () => {
    stubFetch(() => json(200, { ok: true, removed: true }))
    const api = createHttpShareApi({ getToken: () => 'tok_1' })
    expect(await api.removeMember('doc_1', 'u_2')).toBe(true)

    expect(calls[0]!.url).toBe('./api/docs/doc_1/members/u_2')
    expect(calls[0]!.init!.method).toBe('DELETE')
  })

  it('access：PUT /api/docs/:id/access，体是 { access }，解析 { id, access } 与 { document }', async () => {
    stubFetch(() => json(200, { id: 'doc_1', access: 'read_all' }))
    const api = createHttpShareApi({ getToken: () => 'tok_1' })
    const applied = await api.setAccess('doc_1', 'read_all')

    const init = calls[0]!.init!
    expect(calls[0]!.url).toBe('./api/docs/doc_1/access')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ access: 'read_all' })
    expect(applied).toBe('read_all')

    stubFetch(() => json(200, { document: { id: 'doc_1', access: 'edit_all' } }))
    expect(await api.setAccess('doc_1', 'edit_all')).toBe('edit_all')
  })

  it('目录搜索：GET /api/users?q=&limit=，解析 { users }', async () => {
    stubFetch(() =>
      json(200, { users: [{ userId: 'u_2', displayName: '张三', avatarUrl: null }] }),
    )
    const api = createHttpShareApi({ getToken: () => 'tok_1' })
    const users = await api.searchUsers('张', 20)

    expect(calls[0]!.url).toBe('./api/users?q=%E5%BC%A0&limit=20')
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe('Bearer tok_1')
    expect(users).toEqual([{ userId: 'u_2', displayName: '张三', avatarUrl: null }])
  })

  it('403 / 400 显式抛错误码', async () => {
    stubFetch(() => json(403, { error: 'forbidden' }))
    const api = createHttpShareApi({ getToken: () => 'tok_1' })
    await expect(api.listMembers('doc_1')).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
    })

    stubFetch(() => json(400, { error: 'invalid_request' }))
    await expect(api.setMember('doc_1', 'u_1', 'viewer')).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    })
  })
})
