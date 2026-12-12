// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 把状态机接到 Vue 上：组件只跟这个 composable 打交道。
 * 所有异步（保存、409、错误）在这里收口，组件里不出现 await。
 */
import { computed, onBeforeUnmount, onMounted, shallowRef, type ComputedRef, type ShallowRef } from 'vue'

import { DocsApiError, type DocsApi } from './docs-api'
import {
  beginSave,
  canEdit,
  canSave,
  createEditorState,
  draftDelta,
  editDraft,
  isDirty,
  resolveConflict,
  applyConflict,
  applyError,
  applySaved,
  shouldWarnBeforeLeave,
  type ConflictChoice,
  type EditorState,
} from './docs-editor-state'
import { errorText, DRAFT_VERSION, type Doc, type DocErrorCode, type SaveRequest } from './docs-types'

export interface UseDocsEditorOptions {
  doc: Doc
  api: DocsApi
  /**
   * 本地草稿首次落库成功时回调（D19）：上层据此把草稿换成服务端行、
   * 并把新文档插进列表（幂等命中时也会回调，上层按 id 去重）。
   */
  onCreated?: (doc: Doc) => void
}

export interface UseDocsEditor {
  state: ShallowRef<EditorState>
  dirty: ComputedRef<boolean>
  editable: ComputedRef<boolean>
  saveable: ComputedRef<boolean>
  saving: ComputedRef<boolean>
  conflictOpen: ComputedRef<boolean>
  errorMessage: ComputedRef<string | null>
  charCount: ComputedRef<number>
  /** 冲突时本地相对服务端的改动摘要。 */
  delta: ComputedRef<{ titleChanged: boolean; charDelta: number; chars: number } | null>
  setTitle: (value: string) => void
  setContent: (value: string) => void
  save: () => Promise<void>
  chooseConflict: (choice: ConflictChoice) => Promise<void>
  reset: (doc: Doc) => void
}

export function useDocsEditor(options: UseDocsEditorOptions): UseDocsEditor {
  const state = shallowRef<EditorState>(createEditorState(options.doc))

  const api = options.api

  async function send(request: SaveRequest): Promise<void> {
    // D19 草稿首存：服务端还没有这一行，PUT 会 404；改走 POST 幂等创建
    if (state.value.base.version === DRAFT_VERSION) {
      await createThenSave(request)
      return
    }
    try {
      const result = await api.saveDoc(request)
      state.value = result.ok
        ? applySaved(state.value, result.doc)
        : applyConflict(state.value, result.current)
    } catch (error) {
      const code = error instanceof DocsApiError ? (error.code as DocErrorCode) : ('unknown' as DocErrorCode)
      state.value = applyError(state.value, code)
    }
  }

  /**
   * 首次落库：POST 带客户端稳定 id。
   *
   * - 内容与本次草稿一致 → 这次保存已完成（新建或幂等命中，都算同步成功）；
   * - 不一致 → 是幂等命中：服务端行来自更早一次保存，本地草稿在其后又改过。
   *   以返回行为 base 接上乐观锁，再 PUT 一次把本地内容写上去（不会静默丢稿）。
   */
  async function createThenSave(request: SaveRequest): Promise<void> {
    try {
      const created = await api.createDoc({
        id: request.id,
        title: request.title,
        content: request.content,
      })
      options.onCreated?.(created)
      if (created.title === request.title && created.content === request.content) {
        state.value = applySaved(state.value, created)
        return
      }
      state.value = applySaved(state.value, created)
      await send({ ...request, baseVersion: created.version })
    } catch (error) {
      const code = error instanceof DocsApiError ? (error.code as DocErrorCode) : ('unknown' as DocErrorCode)
      state.value = applyError(state.value, code)
    }
  }

  const dirty = computed(() => isDirty(state.value))
  const editable = computed(() => canEdit(state.value))
  const saveable = computed(() => canSave(state.value))
  const saving = computed(() => state.value.status === 'saving')
  const conflictOpen = computed(() => state.value.status === 'conflict' && state.value.conflict !== null)
  const errorMessage = computed(() => (state.value.error === null ? null : errorText(state.value.error)))
  const charCount = computed(() => state.value.draft.content.length)
  const delta = computed(() =>
    conflictOpen.value ? draftDelta(state.value.base, state.value.draft) : null,
  )

  function setTitle(value: string): void {
    state.value = editDraft(state.value, { title: value })
  }

  function setContent(value: string): void {
    state.value = editDraft(state.value, { content: value })
  }

  async function save(): Promise<void> {
    const began = beginSave(state.value)
    state.value = began.state
    if (began.request === null) return
    await send(began.request)
  }

  async function chooseConflict(choice: ConflictChoice): Promise<void> {
    const resolved = resolveConflict(state.value, choice)
    state.value = resolved.state
    if (resolved.request !== null) await send(resolved.request)
  }

  function reset(doc: Doc): void {
    state.value = createEditorState(doc)
  }

  // 关标签页/刷新时拦一下：有未保存内容就问一句
  function beforeUnload(event: BeforeUnloadEvent): void {
    if (!shouldWarnBeforeLeave(state.value)) return
    event.preventDefault()
    // 老浏览器要求给 returnValue 赋值才弹
    event.returnValue = ''
  }

  onMounted(() => window.addEventListener('beforeunload', beforeUnload))
  onBeforeUnmount(() => window.removeEventListener('beforeunload', beforeUnload))

  return {
    state,
    dirty,
    editable,
    saveable,
    saving,
    conflictOpen,
    errorMessage,
    charCount,
    delta,
    setTitle,
    setContent,
    save,
    chooseConflict,
    reset,
  }
}
