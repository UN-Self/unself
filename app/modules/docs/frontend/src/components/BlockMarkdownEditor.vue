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
import { Compartment, EditorState as CmEditorState } from '@codemirror/state'
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightSpecialChars,
  keymap,
  placeholder,
} from '@codemirror/view'
import { Emoji, GFM, parser, Subscript, Superscript } from '@lezer/markdown'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { applySlashCommand, wrapSelection, type SlashCommandId, type WrapKind } from '../lib/docs-block-commands'

/**
 * 块级 Markdown 编辑器：现有最小 CodeMirror 配置，自动高度、无内部滚动，
 * 只负责编辑一段原文并向外转发 change / blur。
 */
const props = withDefaults(
  defineProps<{
    initial: string
    editable: boolean
    placeholder?: string
  }>(),
  { placeholder: '开始写 Markdown…' },
)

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

const emit = defineEmits<{
  change: [source: string]
  blur: []
  ready: []
  selection: [info: SelectionInfo | null]
  slash: [info: SlashInfo | null]
}>()

const root = ref<HTMLDivElement | null>(null)
const host = ref<HTMLDivElement | null>(null)

let view: EditorView | null = null
let composing = false
let suppressBlurUntil = 0
let lastBlurEmit = 0
let lastSlash: { start: number; end: number } | null = null

const editableCompartment = new Compartment()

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

const theme = EditorView.theme({
  '&': {
    height: 'auto',
    backgroundColor: 'transparent',
    color: 'var(--unself-color-text)',
    fontSize: 'var(--unself-font-size-base)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--unself-color-primary-soft)',
  },
  '.cm-cursor': { borderLeftColor: 'var(--unself-color-primary)' },
  '.cm-scroller': {
    overflow: 'visible',
    padding: '0 var(--docs-editor-pad-x, var(--unself-space-6))',
    lineHeight: '1.75',
    fontFamily: 'inherit',
  },
  '.cm-content': {
    maxWidth: '46rem',
    margin: '0 auto',
    padding: 'var(--docs-editor-pad-y, var(--unself-space-6)) 0',
    caretColor: 'var(--unself-color-primary)',
    minHeight: '1.75em',
  },
  '.cm-gutters': { display: 'none' },
  '.cm-placeholder': { color: 'var(--unself-color-text-tertiary)' },
})

function minimalSetup() {
  return [
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    CmEditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    bracketMatching(),
    placeholder(props.placeholder),
    keymap.of([...defaultKeymap, ...historyKeymap]),
  ]
}

function emitBlur(): void {
  const now = Date.now()
  if (now - lastBlurEmit < 100) return
  lastBlurEmit = now
  emit('blur')
}

function shouldSuppressBlur(): boolean {
  return composing || Date.now() < suppressBlurUntil
}

function onCompositionStart(): void {
  composing = true
  emit('selection', null)
  emit('slash', null)
}

function onCompositionEnd(): void {
  composing = false
  // 组合输入结束当帧不提交，等下一帧再允许 blur 提交
  const raf = globalThis.requestAnimationFrame
  if (typeof raf === 'function') {
    suppressBlurUntil = Date.now() + 50
    raf(() => {
      suppressBlurUntil = 0
      emitSelectionAndSlash()
    })
  } else {
    suppressBlurUntil = Date.now() + 50
    emitSelectionAndSlash()
  }
}

function onFocusIn(): void {
  if (view === null || composing) return
  const length = view.state.doc.length
  view.dispatch({ selection: { anchor: length, head: length }, scrollIntoView: false })
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget
  if (next instanceof Node && root.value?.contains(next) === true) return
  if (shouldSuppressBlur()) return
  emitBlur()
}

function onBlur(event: FocusEvent): void {
  const next = event.relatedTarget
  if (next instanceof Node && root.value?.contains(next) === true) return
  if (shouldSuppressBlur()) return
  emitBlur()
}

function emitSelectionAndSlash(): void {
  if (view === null) {
    emit('selection', null)
    emit('slash', null)
    return
  }
  const range = view.state.selection.main
  const text = view.state.sliceDoc(range.from, range.to)
  if (!composing && text.trim() !== '' && view.hasFocus) {
    try {
      const start = view.coordsAtPos(range.from)
      const end = view.coordsAtPos(range.to)
      if (start === null || end === null) {
        emit('selection', null)
        return
      }
      emit('selection', {
        text,
        from: range.from,
        to: range.to,
        x: (start.left + end.right) / 2,
        y: Math.min(start.top, end.top),
      })
    } catch {
      emit('selection', null)
    }
  } else {
    emit('selection', null)
  }

  if (composing || !range.empty) {
    lastSlash = null
    emit('slash', null)
    return
  }
  const head = range.head
  const line = view.state.doc.lineAt(head)
  const prefix = line.text.slice(0, head - line.from)
  const match = /^\s*\/([^\s/]*)$/.exec(prefix)
  if (match !== null) {
    try {
      const slashIndex = line.from + prefix.indexOf('/')
      const coords = view.coordsAtPos(head)
      if (coords === null) {
        lastSlash = null
        emit('slash', null)
        return
      }
      lastSlash = { start: slashIndex, end: head }
      emit('slash', {
        query: match[1] ?? '',
        x: coords.left,
        y: coords.bottom + 6,
      })
    } catch {
      lastSlash = null
      emit('slash', null)
    }
    return
  }
  lastSlash = null
  emit('slash', null)
}

function replaceDoc(next: string, selection?: { from: number; to: number }): void {
  if (view === null) return
  const current = view.state.doc.toString()
  const length = next.length
  const selectionRange =
    selection === undefined
      ? { anchor: length, head: length }
      : { anchor: Math.min(selection.from, length), head: Math.min(selection.to, length) }
  view.dispatch({
    changes: { from: 0, to: current.length, insert: next },
    selection: selectionRange,
  })
  emit('change', next)
}

function applyWrap(kind: WrapKind): string {
  if (view === null) return ''
  const source = view.state.doc.toString()
  const range = view.state.selection.main
  const wrapped = wrapSelection(source, range.from, range.to, kind)
  replaceDoc(wrapped.text, { from: wrapped.from, to: wrapped.to })
  emitSelectionAndSlash()
  return wrapped.text
}

function applySlash(commandId: string): string {
  if (view === null) return ''
  const source = view.state.doc.toString()
  const current = lastSlash
  const cleaned =
    current === null
      ? source
      : source.slice(0, current.start) + source.slice(Math.min(current.end, source.length))
  const transformed = applySlashCommand(cleaned, commandId as SlashCommandId)
  lastSlash = null
  replaceDoc(transformed)
  emit('slash', null)
  emitSelectionAndSlash()
  return transformed
}

function focusEditor(): void {
  if (view === null) return
  view.focus()
  const content = view.contentDOM
  if (typeof content.scrollIntoView === 'function') {
    content.scrollIntoView({ block: 'nearest' })
  }
}

function getSelectedText(): string {
  if (view === null) return ''
  const range = view.state.selection.main
  return view.state.sliceDoc(range.from, range.to)
}

defineExpose({ focus: focusEditor, applyWrap, applySlash, getSelectedText })

onMounted(() => {
  if (host.value === null) return
  view = new EditorView({
    parent: host.value,
    state: CmEditorState.create({
      doc: props.initial,
      extensions: [
        minimalSetup(),
        markdownSupport,
        EditorView.lineWrapping,
        theme,
        editableCompartment.of(EditorView.editable.of(props.editable)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) emit('change', update.state.doc.toString())
          if (update.docChanged || update.selectionSet) emitSelectionAndSlash()
        }),
      ],
    }),
  })

  view.dom.addEventListener('compositionstart', onCompositionStart)
  view.dom.addEventListener('compositionend', onCompositionEnd)
  view.dom.addEventListener('focusin', onFocusIn)
  view.dom.addEventListener('focusout', onFocusOut)
  view.dom.addEventListener('blur', onBlur)
  view.contentDOM.addEventListener('blur', onBlur)

  emit('ready')
})

watch(
  () => props.initial,
  (next) => {
    if (view === null) return
    const current = view.state.doc.toString()
    if (current === next) return
    view.dispatch({ changes: { from: 0, to: current.length, insert: next } })
  },
)

watch(
  () => props.editable,
  (next) => {
    view?.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(next)) })
  },
)

onBeforeUnmount(() => {
  if (view !== null) {
    view.dom.removeEventListener('compositionstart', onCompositionStart)
    view.dom.removeEventListener('compositionend', onCompositionEnd)
    view.dom.removeEventListener('focusin', onFocusIn)
    view.dom.removeEventListener('focusout', onFocusOut)
    view.dom.removeEventListener('blur', onBlur)
    view.contentDOM.removeEventListener('blur', onBlur)
    view.destroy()
    view = null
  }
})
</script>

<template>
  <div ref="root" class="block-markdown-editor">
    <div ref="host" class="cm-host"></div>
  </div>
</template>

<style scoped>
.block-markdown-editor {
  --docs-editor-pad-x: var(--unself-space-6);
  --docs-editor-pad-y: var(--unself-space-2);
  width: 100%;
  background: transparent;
}

.cm-host {
  width: 100%;
}

@media (max-width: 640px) {
  .block-markdown-editor {
    --docs-editor-pad-x: var(--unself-space-4);
    --docs-editor-pad-y: var(--unself-space-2);
  }
}
</style>
