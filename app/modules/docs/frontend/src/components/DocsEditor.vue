<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import {
  bracketMatching,
  defaultHighlightStyle,
  defineLanguageFacet,
  indentOnInput,
  Language,
  LanguageSupport,
  languageDataProp,
  syntaxHighlighting,
} from '@codemirror/language'
import { Compartment, EditorState as CmEditorState, Prec, StateEffect, StateField } from '@codemirror/state'
import {
  Decoration,
  drawSelection,
  dropCursor,
  EditorView,
  highlightSpecialChars,
  keymap,
  placeholder,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { Emoji, GFM, parser, Subscript, Superscript } from '@lezer/markdown'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import UButton from '@unself/ui/button'

import ConflictDialog from './ConflictDialog.vue'
import type { DocsApi } from '../lib/docs-api'
import type { ConflictChoice } from '../lib/docs-editor-state'
import { renderMarkdown } from '../lib/docs-markdown'
import { isDraftDoc, type Doc } from '../lib/docs-types'
import { useDocsEditor } from '../lib/use-docs-editor'

/**
 * D9 编辑器：CodeMirror 6（只开 Markdown 模式）+ 只读预览 + 保存/冲突链路。
 * 逻辑全在 lib/（纯函数 + composable），本文件只负责挂载与转发事件。
 *
 * D20（issue #448）：页头换行与移动端收纳、标题可编辑提示、默认预览（新建例外）、
 * 只读隐藏写操作、编辑/预览同栏宽——五条都是本文件的表现层与初始态调整。
 */
const props = defineProps<{
  doc: Doc
  api: DocsApi
  /** 显式要求以编辑态打开（新建草稿）；默认按 doc 是否为草稿自动判断。 */
  startInEdit?: boolean
}>()

const emit = defineEmits<{
  quote: [text: string]
  /** 本地草稿首次落库成功（D19）：上层更新真实行与列表。 */
  created: [doc: Doc]
}>()

const editor = useDocsEditor({
  doc: props.doc,
  api: props.api,
  onCreated: (doc) => emit('created', doc),
})
const { state, editable, saveable, saving, conflictOpen, errorMessage, charCount, delta, dirty } = editor

/** 默认预览；新建草稿例外（新建即写，issue #448 D20）。 */
function defaultPreview(doc: Doc): boolean {
  return !(props.startInEdit === true || isDraftDoc(doc))
}

const preview = ref(defaultPreview(props.doc))
const host = ref<HTMLDivElement | null>(null)
/** 当前选中的正文文本（空串 = 没选）；供「评论所选」用。 */
const selectedText = ref('')

/** 只读时强制以预览呈现（写操作已隐藏，编辑态没有意义）。 */
const showingPreview = computed(() => preview.value || !editable.value)

const html = computed(() => renderMarkdown(state.value.draft.content))

const roleText = computed(() => {
  const map: Record<string, string> = { owner: '所有者', editor: '可编辑', viewer: '只读' }
  return map[state.value.base.role] ?? state.value.base.role
})

const statusText = computed(() => {
  if (saving.value) return '保存中…'
  if (conflictOpen.value) return '有冲突待处理'
  if (state.value.status === 'error') return '保存失败'
  if (dirty.value) return '未保存'
  return '已同步'
})

const statusTone = computed(() => {
  if (saving.value) return 'busy'
  if (conflictOpen.value || state.value.status === 'error') return 'bad'
  if (dirty.value) return 'warn'
  return 'ok'
})

const editableCompartment = new Compartment()

/**
 * 最小 Markdown 语言支持（按需引入）：只挂 @lezer/markdown 解析器 + GFM 扩展。
 * 不引 @codemirror/lang-markdown（它会静态拉入 lang-html → lang-css/lang-javascript 解析器链），
 * 也不引 basicSetup 里的自动补全/搜索/lint（编辑器并不使用）。
 */
const markdownData = defineLanguageFacet({ commentTokens: { block: { open: '<!--', close: '-->' } } })
const markdownParser = parser.configure([
  GFM,
  Subscript,
  Superscript,
  Emoji,
  { props: [languageDataProp.add({ Document: markdownData })] },
])
const markdownLanguage = new Language(markdownData, markdownParser, [], 'markdown')
const markdownSupport = new LanguageSupport(markdownLanguage)

const minimalSetup = [
  highlightSpecialChars(),
  history(),
  drawSelection(),
  dropCursor(),
  CmEditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  placeholder('开始写 Markdown…'),
  keymap.of([...defaultKeymap, ...historyKeymap]),
]

/** 选区高亮（第二重保险）：用 Decoration 直接给选中区间刷色，不依赖编辑器是否持有焦点。 */
const setSelectionHighlight = StateEffect.define<DecorationSet>()
const selectionHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setSelectionHighlight)) return effect.value
    return tr.docChanged ? Decoration.none : value
  },
  provide: (field) => EditorView.decorations.from(field),
})

let view: EditorView | null = null

/**
 * 编辑区的表现层：只用语义令牌，禁裸色值（docs/modules.md 的前端硬规矩）。
 *
 * D20「编辑/预览同栏宽」：预览是 46rem 居中阅读栏（padding 由 .preview 提供）；
 * 这里把正文列也压到 46rem 并由 .cm-scroller 提供同样的横向内距，
 * 两态切换时正文的横向位置不跳。行号随之隐藏——预览没有行号，保留会破坏对齐，
 * 且 Markdown 写作不依赖行号。
 */
const theme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--unself-color-surface)',
    color: 'var(--unself-color-text)',
    fontSize: 'var(--unself-font-size-base)',
  },
  '&.cm-focused': { outline: 'none' },
  // 选区着色三通道：自绘背景（聚焦/失焦都要）+ 原生 ::selection 兜底；另加 Decoration 双保险
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--unself-color-primary-soft)',
  },
  '.cm-cursor': { borderLeftColor: 'var(--unself-color-primary)' },
  // 行高与预览的 1.75 对齐，切换时不产生纵向跳动
  '.cm-scroller': {
    padding: '0 var(--docs-editor-pad-x, var(--unself-space-6))',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    lineHeight: '1.75',
  },
  // 正文列 = 46rem（内容宽度），横向 padding 0（内距由 scroller 提供），与 .preview 对齐
  '.cm-content': {
    maxWidth: '46rem',
    margin: '0 auto',
    padding: 'var(--docs-editor-pad-y, var(--unself-space-6)) 0',
    caretColor: 'var(--unself-color-primary)',
  },
  '.cm-gutters': { display: 'none' },
  '.cm-placeholder': { color: 'var(--unself-color-text-tertiary)' },
})

onMounted(() => {
  if (host.value === null) return
  view = new EditorView({
    parent: host.value,
    state: CmEditorState.create({
      doc: state.value.draft.content,
      extensions: [
        minimalSetup,
        markdownSupport,
        EditorView.lineWrapping,
        theme,
        editableCompartment.of(EditorView.editable.of(editable.value)),
        selectionHighlightField,
        // Ctrl/Cmd+S 走同一条保存链路，不另开旁路
        Prec.highest(
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                void editor.save()
                return true
              },
            },
          ]),
        ),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) editor.setContent(update.state.doc.toString())
          if (update.selectionSet || update.docChanged) {
            syncSelection(update)
            highlightSelection(update)
          }
        }),
      ],
    }),
  })
})

// 外部改了草稿（重载服务端版本、切换文档）→ 同步进 CodeMirror，且不形成回环
watch(
  () => state.value.draft.content,
  (next) => {
    if (view === null) return
    const current = view.state.doc.toString()
    if (current === next) return
    view.dispatch({ changes: { from: 0, to: current.length, insert: next } })
  },
)

// 角色变化（切 viewer）→ 直接锁编辑区，并以预览呈现（D20：只读隐藏写操作）
watch(editable, (next) => {
  view?.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(next)) })
  if (!next) preview.value = true
})

// 换文档：重建状态、重置默认模式（新建草稿进编辑态，其余进预览态）。
// 同一 id 的行更新（如草稿落库后 version 0→1）不重置——内层 applySaved 已同步 base，
// 保持当前编辑/预览模式，别在保存成功的一瞬间把用户弹回预览。
watch(
  () => props.doc,
  (next, prev) => {
    if (prev !== undefined && next.id === prev.id) return
    editor.reset(next)
    preview.value = defaultPreview(next)
  },
)

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

function onChoose(choice: ConflictChoice): void {
  void editor.chooseConflict(choice)
}

function syncSelection(update: ViewUpdate): void {
  const range = update.state.selection.main
  selectedText.value = update.state.sliceDoc(range.from, range.to)
}

/** 选中区间打标上色；空选区清掉。dispatch 引发的后续更新不含 selectionSet/docChanged，不会成环。 */
function highlightSelection(update: ViewUpdate): void {
  const range = update.state.selection.main
  const decoration = range.empty
    ? Decoration.none
    : Decoration.set([Decoration.mark({ class: 'cm-sel-hl' }).range(range.from, range.to)])
  update.view.dispatch({ effects: setSelectionHighlight.of(decoration) })
}

/** 预览态选区（D18）：渲染后的文字同样可选中评论。点按钮的 mousedown 会清掉原生选区，
 * 所以在 mouseup 先存进 selectedText 缓存，quoteSelection 用缓存值兜底。 */
function capturePreviewSelection(): void {
  const selection = globalThis.getSelection?.()
  selectedText.value = (selection?.toString() ?? '').trim()
}

// 编辑 ⇄ 预览切换时换一个选区世界，旧缓存作废，避免把 A 模式的选区评到 B 模式
watch(showingPreview, () => {
  selectedText.value = ''
})

/** 当前选区的文本（实时读，不依赖缓存值）。 */
function currentSelection(): string {
  const range = view?.state.selection.main
  if (range === undefined) return ''
  return (view?.state.sliceDoc(range.from, range.to) ?? '').trim()
}

/** 把编辑器里选中的文字交给评论侧栏（D10 引用所选）。 */
function quoteSelection(): void {
  const text = currentSelection() !== '' ? currentSelection() : selectedText.value.trim()
  if (text !== '') emit('quote', text)
}

/** 供壳层调用：窄屏从抽屉入口进评论时，把当前选区带成引用（D18 移动端）。 */
/** 壳层返回确认用（D20）：保存中或仍有未保存改动才算「会丢东西」。 */
function hasUnsaved(): boolean {
  return editor.saving.value || editor.dirty.value
}

defineExpose({ takeSelection: currentSelection, hasUnsaved })
</script>

<template>
  <section class="doc-editor">
    <!-- 页头两段式（D20）：标题段与操作段分开，窄屏各自成行、按钮不收缩 -->
    <header class="bar">
      <div class="bar-top">
        <!-- 导航按钮由 App 注入（返回列表属于壳的视图切换，不进编辑器逻辑） -->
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
        />

        <span class="meta">
          {{ state.base.version === 0 ? '草稿' : `v${state.base.version}` }} · {{ roleText }} ·
          {{ charCount }} 字
        </span>

        <span class="status" :data-tone="statusTone" data-test="save-status">{{ statusText }}</span>
      </div>

      <div class="bar-actions">
        <!-- 只读时隐藏全部写操作（D20）：以预览呈现，不摆一排禁用按钮 -->
        <UButton
          v-if="editable"
          variant="outline"
          size="sm"
          class="only-wide"
          data-test="comment-selection"
          :disabled="selectedText.trim() === ''"
          title="先在正文里选中一段文字，再点这里，右侧评论框会带上引用"
          @click="quoteSelection"
        >
          评论所选
        </UButton>

        <UButton
          v-if="editable"
          variant="outline"
          size="sm"
          data-test="toggle-preview"
          :title="preview ? '回到 Markdown 编辑' : '渲染 Markdown 看排版效果'"
          @click="preview = !preview"
        >
          {{ preview ? '编辑' : '预览' }}
        </UButton>

        <UButton
          v-if="editable"
          size="sm"
          data-test="save"
          :disabled="!saveable"
          title="把当前修改存到服务端（快捷键 Cmd/Ctrl+S）"
          @click="editor.save()"
        >
          {{ saving ? '保存中…' : '保存' }}
        </UButton>

        <!-- 壳层注入的补充操作（如窄屏的评论抽屉入口） -->
        <slot name="actions" />
      </div>
    </header>

    <p v-if="errorMessage" class="notice bad" role="alert" data-test="save-error">
      {{ errorMessage }}
    </p>
    <p v-else-if="!editable" class="notice" data-test="readonly-hint">
      你在这份文档里的角色是「只读」，可以查看但不能保存修改。
    </p>

    <div class="body">
      <div ref="host" v-show="!showingPreview" class="cm-host" data-test="cm-host"></div>
      <!-- 安全：唯一来源 renderMarkdown（markdown-it html:false + DOMPurify 白名单） -->
      <!-- eslint-disable-next-line vue/no-v-html -->
      <article
        v-if="showingPreview"
        class="preview"
        data-test="preview"
        @mouseup="capturePreviewSelection"
        v-html="html"
      ></article>
    </div>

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

/* 页头：两段式，放不下时自动换行（D20 移动端收纳的骨架） */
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

/* 标题：独占一行里伸缩，但保底可读宽度（390px 下不再被压成 16px） */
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
/* D20：标题看起来必须像"能改的"——悬停给浅底与边框，聚焦给焦点环 */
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

/* 操作段：独占一行、右对齐、按钮不收缩（窄屏换行而不是被挤扁） */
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
  font-size: var(--unself-font-size-xs);
  padding: 2px var(--unself-space-2);
  border-radius: var(--unself-radius-full);
  background: var(--unself-color-surface-active);
  color: var(--unself-color-text-secondary);
  white-space: nowrap;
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

.cm-host {
  height: 100%;
}

/* 选区双保险的界面侧：Decoration 打标的 span 直接刷主色软化令牌，与焦点态无关 */
.cm-host :deep(.cm-sel-hl) {
  background-color: var(--unself-color-primary-soft) !important;
}

.preview {
  padding: var(--unself-space-6);
  max-width: 46rem;
  margin: 0 auto;
  color: var(--unself-color-text);
  line-height: 1.75;
}
.preview :deep(h1),
.preview :deep(h2),
.preview :deep(h3) {
  line-height: 1.3;
  margin: var(--unself-space-5) 0 var(--unself-space-3);
}
.preview :deep(h1) {
  font-size: var(--unself-font-size-2xl);
}
.preview :deep(h2) {
  font-size: var(--unself-font-size-xl);
}
.preview :deep(code) {
  background: var(--unself-color-surface-active);
  border-radius: var(--unself-radius-sm);
  padding: 0 var(--unself-space-1);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.preview :deep(pre) {
  background: var(--unself-color-bg);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-3);
  overflow: auto;
}
.preview :deep(pre code) {
  background: transparent;
  padding: 0;
}
.preview :deep(blockquote) {
  margin: var(--unself-space-3) 0;
  padding-left: var(--unself-space-3);
  border-left: 3px solid var(--unself-color-border);
  color: var(--unself-color-text-secondary);
}
.preview :deep(a) {
  color: var(--unself-color-primary);
}
.preview :deep(table) {
  border-collapse: collapse;
  width: 100%;
}
.preview :deep(th),
.preview :deep(td) {
  border: 1px solid var(--unself-color-border);
  padding: var(--unself-space-2);
  text-align: left;
}

/* 窄屏收纳（D20）：次要信息与次要按钮让位给标题和主操作 */
@media (max-width: 640px) {
  .meta {
    display: none;
  }
  .only-wide {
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
  /* 返回按钮与状态不收缩不换行，把剩余宽度让给标题；标题可缩到任意窄并横向滚动 */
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
  .cm-host {
    --docs-editor-pad-x: var(--unself-space-4);
    --docs-editor-pad-y: var(--unself-space-4);
  }
  .preview {
    padding: var(--unself-space-4);
  }
  .preview :deep(table) {
    display: block;
    overflow-x: auto;
  }
}
</style>
