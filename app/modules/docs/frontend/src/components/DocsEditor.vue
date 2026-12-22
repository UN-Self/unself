<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from 'vue'

import ConflictDialog from './ConflictDialog.vue'
import DocsBlock from './DocsBlock.vue'
import SelectionToolbar from './SelectionToolbar.vue'
import SlashMenu from './SlashMenu.vue'
import type { DocsApi } from '../lib/docs-api'
import { SLASH_COMMANDS, type WrapKind } from '../lib/docs-block-commands'
import { appendBlock, parseDocBlocks, updateBlock, type DocBlock } from '../lib/docs-blocks'
import type { ConflictChoice } from '../lib/docs-editor-state'
import { isDraftDoc, type Doc } from '../lib/docs-types'
import { useDocsEditor } from '../lib/use-docs-editor'

/**
 * 文档编辑器：按顶层块渲染，点某块进该块源码编辑，失焦自动提交、重解析并保存；
 * 页头只保留标题与保存状态，不再有「预览 / 保存」按钮；评论由 App 注入底部插槽。
 */
const props = defineProps<{
  doc: Doc
  api: DocsApi
  /** 兼容旧调用：显式要求以编辑态打开（新建草稿）；默认按 doc 是否为草稿自动判断。 */
  startInEdit?: boolean
}>()

const emit = defineEmits<{
  quote: [text: string]
  created: [doc: Doc]
}>()

const editor = useDocsEditor({
  doc: props.doc,
  api: props.api,
  onCreated: (doc) => emit('created', doc),
})
const { state, editable, saving, conflictOpen, errorMessage, charCount, delta, dirty } = editor

interface DocsBlockExpose {
  focus(): void
  applyWrap(kind: WrapKind): string
  applySlash(commandId: string): string
  getSelectedText(): string
}

interface SelectionInfo {
  text: string
  from: number
  to: number
  x: number
  y: number
}

interface SlashInfo {
  query: string
  x: number
  y: number
}

interface ToolbarState {
  mode: 'comment' | 'format'
  text: string
  x: number
  y: number
}

interface NewBlockState {
  id: string
  afterId: string | null
}

const editingId = ref<string | null>(null)
const activeSource = ref('')
const newBlock = ref<NewBlockState | null>(null)
const slashInfo = ref<SlashInfo | null>(null)
const toolbar = ref<ToolbarState | null>(null)
const blockRefs = new Map<string, DocsBlockExpose>()
let newBlockSeq = 0

const blocks = computed<DocBlock[]>(() => {
  const parsed = parseDocBlocks(state.value.draft.content)
  const pending = newBlock.value
  if (pending === null) return parsed
  const synthetic: DocBlock = { id: pending.id, kind: 'paragraph', source: '', from: 0, to: 0 }
  if (pending.afterId === null) return [...parsed, synthetic]
  const index = parsed.findIndex((block) => block.id === pending.afterId)
  if (index < 0) return [...parsed, synthetic]
  return [...parsed.slice(0, index + 1), synthetic, ...parsed.slice(index + 1)]
})

const roleText = computed(() => {
  const map: Record<string, string> = { owner: '所有者', editor: '可编辑', viewer: '只读' }
  return map[state.value.base.role] ?? state.value.base.role
})

const statusText = computed(() => {
  if (saving.value) return '保存中…'
  if (conflictOpen.value) return '有冲突待处理'
  if (state.value.status === 'error') return '保存失败，点此重试'
  if (dirty.value) return '未保存'
  return '已保存'
})

const statusTone = computed(() => {
  if (saving.value) return 'busy'
  if (conflictOpen.value || state.value.status === 'error') return 'bad'
  if (dirty.value) return 'warn'
  return 'ok'
})

const toolbarItems = computed(() => {
  if (toolbar.value === null) return []
  if (toolbar.value.mode === 'comment') return [{ id: 'comment', label: '评论', title: '引用这段文字去底部评论' }]
  return [
    { id: 'bold', label: '加粗', title: '加粗选中文字' },
    { id: 'italic', label: '斜体', title: '斜体选中文字' },
    { id: 'code', label: '代码', title: '行内代码' },
    { id: 'quote', label: '引用', title: '切换引用块' },
    { id: 'comment', label: '评论', title: '引用这段文字去底部评论' },
  ]
})

function setBlockRef(id: string, el: Element | ComponentPublicInstance | null): void {
  const exposed = el as unknown as DocsBlockExpose | null
  if (exposed !== null && typeof exposed.focus === 'function') {
    blockRefs.set(id, exposed)
  } else {
    blockRefs.delete(id)
  }
}

function clearFloats(): void {
  slashInfo.value = null
  toolbar.value = null
}

function closeSlash(): void {
  slashInfo.value = null
}

function clearEditing(): void {
  editingId.value = null
  activeSource.value = ''
  newBlock.value = null
  clearFloats()
}

function focusActiveBlock(id: string): void {
  void nextTick(() => {
    blockRefs.get(id)?.focus()
  })
}

function insertAfter(content: string, afterId: string | null, source: string): string {
  if (content === '') return source
  if (afterId === null) return appendBlock(content, source)
  const parsed = parseDocBlocks(content)
  const target = parsed.find((block) => block.id === afterId)
  if (target === undefined) return appendBlock(content, source)
  return updateBlock(content, target, `${target.source}\n\n${source}`)
}

function commitBlock(id: string, source: string): void {
  if (newBlock.value?.id === id) {
    const pending = newBlock.value
    newBlock.value = null
    if (editingId.value === id) {
      editingId.value = null
      activeSource.value = ''
    }
    if (source.trim() !== '') {
      editor.setContent(insertAfter(state.value.draft.content, pending.afterId, source))
      void editor.flush()
    }
    return
  }

  if (editingId.value === id) {
    editingId.value = null
    activeSource.value = ''
  }
  const current = parseDocBlocks(state.value.draft.content)
  const target = current.find((block) => block.id === id)
  if (target === undefined || target.source === source) return
  editor.setContent(updateBlock(state.value.draft.content, target, source))
  void editor.flush()
}

function commitActiveEditing(): void {
  const id = editingId.value
  if (id === null) return
  commitBlock(id, activeSource.value)
}

function activateBlock(id: string): void {
  if (!editable.value || editingId.value === id) return
  commitActiveEditing()
  const target = blocks.value.find((block) => block.id === id)
  if (target === undefined) return
  editingId.value = id
  activeSource.value = target.source
  clearFloats()
  focusActiveBlock(id)
}

function startNewBlock(afterId: string | null): void {
  if (!editable.value) return
  commitActiveEditing()
  newBlockSeq += 1
  const id = `__new-${newBlockSeq}`
  newBlock.value = { id, afterId }
  editingId.value = id
  activeSource.value = ''
  clearFloats()
  focusActiveBlock(id)
}

function onBlockChange(id: string, source: string): void {
  if (editingId.value === id) activeSource.value = source
}

function onTitleBlur(): void {
  if (editable.value && dirty.value) void editor.flush()
}

function onStatusClick(): void {
  if (state.value.status === 'error') {
    void editor.retrySave()
    return
  }
  if (editable.value && dirty.value) void editor.flush()
}

function onEditorSelection(info: SelectionInfo | null): void {
  if (info === null || info.text.trim() === '' || slashInfo.value !== null || editingId.value === null) {
    if (toolbar.value?.mode === 'format') toolbar.value = null
    return
  }
  toolbar.value = {
    mode: 'format',
    text: info.text,
    x: info.x,
    y: info.y > 56 ? info.y - 46 : info.y + 48,
  }
}

function onSlash(info: SlashInfo | null): void {
  if (info === null || !editable.value || editingId.value === null) {
    slashInfo.value = null
    return
  }
  slashInfo.value = info
  toolbar.value = null
}

function onSlashSelect(commandId: string): void {
  const id = editingId.value
  if (id === null) {
    closeSlash()
    return
  }
  const block = blockRefs.get(id)
  if (block === undefined) {
    closeSlash()
    return
  }
  const known = SLASH_COMMANDS.some((command) => command.id === commandId)
  if (!known) {
    closeSlash()
    return
  }
  const next = block.applySlash(commandId)
  activeSource.value = next
  closeSlash()
  if (commandId === 'paragraph') {
    const afterId = newBlock.value?.id === id ? newBlock.value.afterId : id
    commitBlock(id, next)
    startNewBlock(afterId)
  }
}

function onCanvasPointerUp(): void {
  if (editingId.value !== null) return
  const selection = globalThis.getSelection?.()
  const text = selection?.toString().trim() ?? ''
  if (selection === undefined || selection === null || text === '' || selection.rangeCount === 0) {
    if (toolbar.value?.mode === 'comment') toolbar.value = null
    return
  }
  const anchor = selection.anchorNode
  const element = anchor instanceof Element ? anchor : anchor?.parentElement
  if (element == null || element.closest('.doc-block') === null) {
    if (toolbar.value?.mode === 'comment') toolbar.value = null
    return
  }
  const rect = selection.getRangeAt(0).getBoundingClientRect()
  toolbar.value = {
    mode: 'comment',
    text,
    x: rect.left + rect.width / 2,
    y: rect.top > 56 ? rect.top - 46 : rect.bottom + 10,
  }
  slashInfo.value = null
}

function onToolbarSelect(id: string): void {
  const info = toolbar.value
  if (info === null) return
  toolbar.value = null
  if (id === 'comment') {
    emit('quote', info.text)
    return
  }
  const activeId = editingId.value
  if (activeId === null) return
  const block = blockRefs.get(activeId)
  if (block === undefined) return
  const next = block.applyWrap(id as WrapKind)
  activeSource.value = next
}

function onToolbarDismiss(): void {
  toolbar.value = null
}

function onWindowPointerDown(event: PointerEvent): void {
  const target = event.target
  if (target instanceof Element && target.closest('.selection-toolbar') !== null) return
  if (toolbar.value !== null) toolbar.value = null
}

function onChoose(choice: ConflictChoice): void {
  void editor.chooseConflict(choice)
}

function maybeStartDraft(): void {
  if (!editable.value) return
  if (state.value.draft.content !== '' || editingId.value !== null) return
  if (props.startInEdit === true || isDraftDoc(props.doc)) startNewBlock(null)
}

watch(
  () => props.doc,
  (next, prev) => {
    if (prev !== undefined && next.id === prev.id) return
    editor.reset(next)
    clearEditing()
    void nextTick(maybeStartDraft)
  },
)

watch(editable, (next) => {
  if (!next) {
    commitActiveEditing()
    clearEditing()
  }
})

onMounted(() => {
  window.addEventListener('pointerdown', onWindowPointerDown)
  maybeStartDraft()
})

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onWindowPointerDown)
})

function currentSelection(): string {
  const activeId = editingId.value
  if (activeId !== null) {
    const active = blockRefs.get(activeId)?.getSelectedText() ?? ''
    if (active !== '') return active.trim()
  }
  return (globalThis.getSelection?.()?.toString() ?? '').trim()
}

function hasUnsaved(): boolean {
  return editor.saving.value || editor.dirty.value
}

defineExpose({ takeSelection: currentSelection, hasUnsaved })
</script>

<template>
  <section class="doc-editor">
    <header class="bar">
      <div class="bar-top">
        <slot name="leading" />

        <input
          class="title-input"
          type="text"
          placeholder="未命名文档"
          :value="state.draft.title"
          :readonly="!editable"
          aria-label="文档标题"
          :title="editable ? '点击可修改文档标题' : undefined"
          @input="editor.setTitle(($event.target as HTMLInputElement).value)"
          @blur="onTitleBlur"
          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
        />

        <span class="meta">{{ roleText }} · {{ charCount }} 字</span>

        <button
          type="button"
          class="status"
          :data-tone="statusTone"
          data-test="save-status"
          :title="state.status === 'error' ? '点击重试保存' : '修改会自动保存'"
          @click="onStatusClick"
        >
          {{ statusText }}
        </button>
      </div>

      <div v-if="$slots.actions" class="bar-actions">
        <slot name="actions" />
      </div>
    </header>

    <p v-if="errorMessage" class="notice bad" role="alert" data-test="save-error">
      {{ errorMessage }}
    </p>
    <p v-else-if="!editable" class="notice" data-test="readonly-hint">
      你在这份文档里的角色是「只读」，可以查看但不能修改正文。
    </p>

    <div class="body">
      <div
        class="blocks"
        data-test="doc-blocks"
        @mouseup="onCanvasPointerUp"
        @touchend="onCanvasPointerUp"
        @keyup="onCanvasPointerUp"
      >
        <DocsBlock
          v-for="block in blocks"
          :key="block.id"
          :ref="(el) => setBlockRef(block.id, el)"
          :block="block"
          :editable="editable"
          :editing="editingId === block.id"
          @activate="activateBlock"
          @commit="commitBlock"
          @change="onBlockChange"
          @selection="onEditorSelection"
          @slash="onSlash"
        />

        <p v-if="blocks.length === 0 && editingId === null && !editable" class="empty-hint" data-test="doc-empty">
          这篇文档还没有内容。
        </p>

        <!-- 文末空白区：像文档编辑器一样点一下直接写，不再摆「新建段落」按钮 -->
        <div
          v-if="editable && editingId === null && newBlock === null"
          class="tail"
          :class="{ 'tail-empty': blocks.length === 0 }"
          role="button"
          tabindex="0"
          :aria-label="blocks.length === 0 ? '开始写' : '继续写'"
          :data-test="blocks.length === 0 ? 'start-writing' : 'continue-writing'"
          @click="startNewBlock(null)"
          @keydown.enter.prevent="startNewBlock(null)"
        >
          <span>{{ blocks.length === 0 ? '开始写…' : '继续写…' }}</span>
        </div>
      </div>

      <div v-if="$slots.footer" class="doc-footer">
        <slot name="footer" />
      </div>
    </div>

    <SelectionToolbar
      :visible="toolbar !== null && slashInfo === null"
      :x="toolbar?.x ?? 0"
      :y="toolbar?.y ?? 0"
      :items="toolbarItems"
      @select="onToolbarSelect"
      @dismiss="onToolbarDismiss"
    />

    <SlashMenu
      :open="slashInfo !== null"
      :query="slashInfo?.query ?? ''"
      :x="slashInfo?.x ?? 0"
      :y="slashInfo?.y ?? 0"
      @select="onSlashSelect"
      @close="closeSlash"
    />

    <ConflictDialog
      :open="conflictOpen"
      :current="state.conflict"
      :local-chars="delta?.chars ?? 0"
      :char-delta="delta?.charDelta ?? 0"
      :title-changed="delta?.titleChanged ?? false"
      @choose="onChoose"
    />
  </section>
</template>

<style scoped>
.doc-editor {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-lg);
  overflow: hidden;
}

.bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--unself-space-2) var(--unself-space-3);
  padding: var(--unself-space-3) var(--unself-space-4);
  border-bottom: 1px solid var(--unself-color-border);
  background: var(--unself-color-bg);
}

.bar-top {
  display: flex;
  align-items: center;
  gap: var(--unself-space-3);
  flex: 1 1 100%;
  min-width: 0;
}

.title-input {
  flex: 1 1 auto;
  min-width: 8rem;
  font-size: var(--unself-font-size-lg);
  font-weight: 600;
  color: var(--unself-color-text);
  background: transparent;
  border: 1px solid transparent;
  padding: var(--unself-space-1) var(--unself-space-2);
  border-radius: var(--unself-radius-sm);
  cursor: text;
}
.title-input:hover:not([readonly]) {
  background: var(--unself-color-surface-active);
  border-color: var(--unself-color-border);
}
.title-input:focus-visible {
  outline: none;
  background: var(--unself-color-surface);
  box-shadow: var(--unself-focus-ring);
}
.title-input[readonly] {
  cursor: default;
}
.title-input::placeholder {
  color: var(--unself-color-text-tertiary);
}

.bar-actions {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--unself-space-2);
  margin-left: auto;
  flex-shrink: 0;
}
.bar-actions :deep(button) {
  white-space: nowrap;
}

.meta {
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
  white-space: nowrap;
}

.status {
  appearance: none;
  border: 0;
  font: inherit;
  font-size: var(--unself-font-size-xs);
  padding: 2px var(--unself-space-2);
  border-radius: var(--unself-radius-full);
  background: var(--unself-color-surface-active);
  color: var(--unself-color-text-secondary);
  white-space: nowrap;
  cursor: pointer;
}
.status[data-tone='ok'] {
  background: var(--unself-color-primary-soft);
  color: var(--unself-color-primary);
}
.status[data-tone='warn'] {
  background: var(--unself-color-warning);
  color: var(--unself-color-surface);
}
.status[data-tone='bad'] {
  background: var(--unself-color-danger-soft);
  color: var(--unself-color-danger);
}
.status[data-tone='busy'] {
  background: var(--unself-color-info);
  color: var(--unself-color-surface);
}

.notice {
  margin: 0;
  padding: var(--unself-space-2) var(--unself-space-4);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
  border-bottom: 1px solid var(--unself-color-border);
}
.notice.bad {
  color: var(--unself-color-danger);
  background: var(--unself-color-danger-soft);
}

.body {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.blocks {
  padding-top: var(--unself-space-3);
}

.empty-hint {
  max-width: 46rem;
  margin: 0 auto;
  padding: var(--unself-space-6);
  text-align: center;
  color: var(--unself-color-text-tertiary);
  font-size: var(--unself-font-size-sm);
}

.tail {
  max-width: 46rem;
  min-height: calc(var(--unself-space-8) * 2);
  margin: 0 auto;
  padding: var(--unself-space-2) var(--unself-space-6);
  color: var(--unself-color-text-tertiary);
  font-size: var(--unself-font-size-sm);
  line-height: 1.75;
  cursor: text;
  border-radius: var(--unself-radius-sm);
}
.tail-empty {
  min-height: calc(var(--unself-space-8) * 3);
  padding-top: var(--unself-space-6);
}
.tail span {
  opacity: 0;
  transition: opacity var(--unself-duration-fast) var(--unself-ease-out);
}
.tail:hover span,
.tail:focus-visible span {
  opacity: 1;
}
.tail:focus-visible {
  outline: none;
  box-shadow: var(--unself-focus-ring);
}

.doc-footer {
  max-width: 46rem;
  margin: 0 auto;
  padding: 0 var(--unself-space-6);
}

@media (max-width: 640px) {
  .meta {
    display: none;
  }
  .bar {
    padding: var(--unself-space-2) var(--unself-space-3);
    gap: var(--unself-space-2);
  }
  .bar-top {
    gap: var(--unself-space-2);
    flex-wrap: nowrap;
  }
  .bar-top :deep(button),
  .status {
    flex: 0 0 auto;
    white-space: nowrap;
  }
  .title-input {
    flex: 1 1 0;
    width: 0;
    min-width: 0;
    font-size: var(--unself-font-size-lg);
    padding: var(--unself-space-1) var(--unself-space-1);
  }
  .bar-actions {
    flex: 1 1 100%;
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  .empty-hint {
    padding: var(--unself-space-4);
  }
  .tail {
    padding: var(--unself-space-2) var(--unself-space-4);
  }
  .tail span {
    opacity: 0.8;
  }
  .doc-footer {
    padding: 0 var(--unself-space-4);
  }
}
</style>
