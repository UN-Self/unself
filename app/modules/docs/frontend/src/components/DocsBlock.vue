<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import BlockMarkdownEditor from './BlockMarkdownEditor.vue'
import type { DocBlock } from '../lib/docs-blocks'
import { renderMarkdown } from '../lib/docs-markdown'

const props = defineProps<{
  block: DocBlock
  editable: boolean
  editing: boolean
}>()

const emit = defineEmits<{
  activate: [id: string]
  commit: [id: string, source: string]
  cancel: [id: string]
  change: [id: string, source: string]
  selection: [info: { text: string; from: number; to: number; x: number; y: number } | null]
  slash: [info: { query: string; x: number; y: number } | null]
}>()

interface BlockEditorExpose {
  focus(): void
  applyWrap(kind: 'bold' | 'italic' | 'code' | 'quote'): string
  applySlash(commandId: string): string
  getSelectedText(): string
}

const draft = ref(props.block.source)
const editorRef = ref<BlockEditorExpose | null>(null)

defineExpose({
  focus: () => editorRef.value?.focus(),
  applyWrap: (kind: 'bold' | 'italic' | 'code' | 'quote') => editorRef.value?.applyWrap(kind) ?? '',
  applySlash: (commandId: string) => editorRef.value?.applySlash(commandId) ?? '',
  getSelectedText: () => editorRef.value?.getSelectedText() ?? '',
})

// 安全：唯一来源 renderMarkdown（markdown-it html:false + DOMPurify 白名单）
const html = computed(() => renderMarkdown(props.block.source))

watch(
  () => props.block.source,
  (next) => {
    if (!props.editing) draft.value = next
  },
)

watch(
  () => props.editing,
  (next) => {
    if (next) draft.value = props.block.source
  },
)

function onActivate(): void {
  if (!props.editable) return
  const selection = globalThis.getSelection?.()
  if (selection !== undefined && selection !== null && selection.toString().trim() !== '') return
  emit('activate', props.block.id)
}

function onChange(source: string): void {
  draft.value = source
  emit('change', props.block.id, source)
}

function onBlur(): void {
  emit('commit', props.block.id, draft.value)
}
</script>

<template>
  <div
    class="doc-block"
    :class="{ editing }"
    data-test="doc-block"
    :data-block-kind="block.kind"
  >
    <BlockMarkdownEditor
      v-if="editing"
      ref="editorRef"
      :key="block.id"
      :initial="block.source"
      :editable="editable"
      @change="onChange"
      @blur="onBlur"
      @selection="emit('selection', $event)"
      @slash="emit('slash', $event)"
    />
    <!-- 安全：仅渲染 renderMarkdown 输出（见 docs-markdown.ts） -->
    <!-- eslint-disable-next-line vue/no-v-html -->
    <article v-else class="preview" @click="onActivate" v-html="html"></article>
  </div>
</template>

<style scoped>
.doc-block {
  width: 100%;
}

.preview {
  padding: var(--unself-space-1) var(--unself-space-6);
  max-width: 46rem;
  margin: 0 auto;
  color: var(--unself-color-text);
  line-height: 1.75;
  cursor: text;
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
.preview :deep(p) {
  margin: 0 0 var(--unself-space-3);
}
.preview :deep(ul),
.preview :deep(ol) {
  margin: 0 0 var(--unself-space-3);
  padding-left: var(--unself-space-6);
}
.preview :deep(li) {
  margin: var(--unself-space-1) 0;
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
.preview :deep(hr) {
  border: none;
  border-top: 1px solid var(--unself-color-border);
  margin: var(--unself-space-4) 0;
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

@media (max-width: 640px) {
  .preview {
    padding: var(--unself-space-1) var(--unself-space-4);
  }
  .preview :deep(table) {
    display: block;
    overflow-x: auto;
  }
}
</style>
