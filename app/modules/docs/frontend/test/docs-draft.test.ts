// SPDX-License-Identifier: AGPL-3.0-only

/**
 * D19 本地草稿链路：草稿判定、首次保存走 POST、幂等命中后接一次 PUT。
 * 后端幂等口径见 issue #448：POST /api/docs 接受客户端 id，同 id 同 owner 返回现有行。
 */
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'

import type { DocsApi } from '../src/lib/docs-api'
import { createMockDocsApi } from '../src/lib/docs-api-mock'
import { DRAFT_VERSION, isDraftDoc, type Doc } from '../src/lib/docs-types'
import { useDocsEditor } from '../src/lib/use-docs-editor'

function draftDoc(overrides: Partial<Doc> = {}): Doc {
  return {
    id: 'client-uuid-1',
    title: '未命名文档',
    content: '',
    ownerId: 'u_1',
    version: DRAFT_VERSION,
    createdAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
    role: 'owner',
    ...overrides,
  }
}

/** 极简宿主：只为了给 composable 一个组件上下文。 */
function mountEditor(doc: Doc, api: DocsApi) {
  const Harness = defineComponent({
    props: { doc: { type: Object, required: true }, api: { type: Object, required: true } },
    setup(props, { expose }) {
      const editor = useDocsEditor({ doc: props.doc as Doc, api: props.api as DocsApi })
      expose({ editor })
      return () => h('div')
    },
  })
  const wrapper = mount(Harness, { props: { doc, api } })
  return { wrapper, editor: () => (wrapper.vm as unknown as { editor: ReturnType<typeof useDocsEditor> }).editor }
}

describe('草稿判定（D19）', () => {
  it('version=0 是草稿，服务端行（≥1）不是', () => {
    expect(isDraftDoc({ version: 0 })).toBe(true)
    expect(isDraftDoc({ version: 1 })).toBe(false)
  })
})

describe('首次保存走幂等 POST（D19）', () => {
  it('草稿保存发 createDoc 而不是 saveDoc，成功后 base 变成服务端行', async () => {
    const mock = createMockDocsApi()
    const createSpy = vi.spyOn(mock, 'createDoc')
    const saveSpy = vi.spyOn(mock, 'saveDoc')

    // 真实路径：用户先往空白草稿里写字（产生未保存改动），再点保存
    const doc = draftDoc({ title: '第一篇', content: '' })
    const { editor } = mountEditor(doc, mock)
    editor().setContent('正文')

    await editor().save()

    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenCalledWith({
      id: 'client-uuid-1',
      title: '第一篇',
      content: '正文',
    })
    // 内容一致 → 不再补 PUT
    expect(saveSpy).not.toHaveBeenCalled()
    expect(editor().state.value.base.version).toBe(1)
    expect(editor().dirty.value).toBe(false)
  })

  it('幂等命中（服务端已有同 id 但内容更旧）→ 接一次 PUT 把本地草稿写上去，不丢稿', async () => {
    // 服务端已存在同 id 的行（上次保存成功但响应丢了），内容落后于本地草稿
    const mock = createMockDocsApi(
      draftDoc({ title: '旧标题', content: '旧正文', version: 4, role: 'owner' }),
    )
    const saveSpy = vi.spyOn(mock, 'saveDoc')

    const doc = draftDoc()
    const { editor } = mountEditor(doc, mock)
    editor().setTitle('新标题')
    editor().setContent('新正文')

    await editor().save()

    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(saveSpy.mock.calls[0]![0]).toMatchObject({
      id: 'client-uuid-1',
      title: '新标题',
      content: '新正文',
      baseVersion: 4,
    })
    // 补 PUT 后本地内容成为服务端内容
    expect((await mock.getDoc('client-uuid-1')).content).toBe('新正文')
    expect(editor().dirty.value).toBe(false)
  })

  it('createDoc 失败 → 状态机进错误态，草稿内容不丢', async () => {
    const mock = createMockDocsApi()
    vi.spyOn(mock, 'createDoc').mockRejectedValue(new Error('offline'))

    const doc = draftDoc()
    const { editor } = mountEditor(doc, mock)
    editor().setContent('离线写的内容')

    await editor().save()

    expect(editor().state.value.status).toBe('error')
    expect(editor().state.value.draft.content).toBe('离线写的内容')
    expect(editor().state.value.base.version).toBe(0)
  })
})
