<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'

import { X } from 'lucide-vue-next'

import UButton from '@unself/ui/button'

import type { CommentsApi, DocComment } from '../lib/docs-api-mock'

/**
 * D10/D18 评论侧栏。
 *
 * 契约真值：issue #448（原文同步 `docs/modules.md`）——评论端点已进 REST 路由表，
 * viewer 也能发评论；删除权在「评论作者 或 文档 owner」（API 侧裁决，这里只做界面映射）。
 * 表结构：id / doc_id / author_id / body / created_at / deleted_at（软删）。
 */
const props = defineProps<{
  docId: string
  api: CommentsApi
  /** 当前用户 id：自己的评论可删。 */
  meId: string
  /** 当前用户是文档 owner：任何评论都可删（官网口径：作者或 owner）。 */
  canDeleteAll?: boolean
  /** 从编辑器带过来的「引用所选」文本；null/空表示没有引用。 */
  quote?: string | null
}>()

const emit = defineEmits<{ clear: [] }>()

const comments = ref<DocComment[]>([])
const body = ref('')
const loading = ref(false)
const error = ref<string | null>(null)
/** 引用到达时要滚到输入框并聚焦，不然在窄窗口里用户看不到任何反馈。 */
const composeEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLTextAreaElement | null>(null)

watch(
  () => props.quote,
  (next) => {
    if (next == null || next.trim() === '') return
    composeEl.value?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    inputEl.value?.focus()
  },
)

async function load(id: string): Promise<void> {
  loading.value = true
  error.value = null
  try {
    comments.value = await props.api.listComments(id)
  } catch {
    error.value = '评论加载失败，请稍后重试。'
  } finally {
    loading.value = false
  }
}

onMounted(() => void load(props.docId))
watch(
  () => props.docId,
  (next) => void load(next),
)

/** 删除权：自己的评论，或（文档 owner 时的）任何评论。软删行不再显示删除。 */
function canDelete(comment: DocComment): boolean {
  if (comment.deletedAt != null) return false
  return comment.authorId === props.meId || props.canDeleteAll === true
}

async function submit(): Promise<void> {
  const text = body.value.trim()
  if (text === '' || loading.value) return
  const quote = props.quote?.trim() ?? ''
  const full = quote === '' ? text : `> ${quote}\n\n${text}`
  try {
    const created = await props.api.addComment(props.docId, full)
    comments.value = [...comments.value, created]
    body.value = ''
    emit('clear')
  } catch {
    error.value = '评论发送失败。'
  }
}

async function remove(id: string): Promise<void> {
  try {
    await props.api.deleteComment(props.docId, id)
    // 软删：本地同步打占位标记，不把行扔掉（与列表口径一致）
    comments.value = comments.value.map((item) =>
      item.id === id ? { ...item, deletedAt: new Date().toISOString() } : item,
    )
  } catch {
    error.value = '评论删除失败。'
  }
}

function dismissQuote(): void {
  emit('clear')
}

function formatTime(iso: string): string {
  const time = new Date(iso)
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString('zh-CN', { hour12: false })
}
</script>

<template>
  <section class="comments" data-test="comment-panel">
    <header>
      <h3>评论</h3>
      <span class="count">{{ comments.length }}</span>
    </header>

    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <ul class="list">
      <li v-for="comment in comments" :key="comment.id">
        <div class="meta">
          <span class="author">{{ comment.authorName }}</span>
          <time>{{ formatTime(comment.createdAt) }}</time>
          <button
            v-if="canDelete(comment)"
            type="button"
            class="link"
            :data-test="`comment-delete-${comment.id}`"
            @click="remove(comment.id)"
          >
            删除
          </button>
        </div>
        <p v-if="comment.deletedAt" class="body tombstone" data-test="comment-tombstone">
          该评论已删除
        </p>
        <p v-else class="body">{{ comment.body }}</p>
      </li>
      <li v-if="!loading && comments.length === 0" class="empty">还没有评论。</li>
    </ul>

    <form ref="composeEl" class="compose" @submit.prevent="submit">
      <div v-if="quote" class="quote" data-test="comment-quote">
        <span class="quote-text">{{ quote }}</span>
        <button type="button" class="link" aria-label="移除引用" @click="dismissQuote">
          <X :size="14" aria-hidden="true" />
        </button>
      </div>
      <textarea
        ref="inputEl"
        v-model="body"
        rows="3"
        placeholder="就这份文档说点什么…"
        aria-label="评论内容"
        data-test="comment-input"
      />
      <UButton type="submit" size="sm" class="submit" :disabled="body.trim() === ''" data-test="comment-submit">
        发表
      </UButton>
    </form>
  </section>
</template>

<style scoped>
.comments {
  display: flex;
  flex-direction: column;
  width: 100%;
  background: var(--unself-color-surface);
  border-top: 1px solid var(--unself-color-border);
  padding: var(--unself-space-6) 0;
}

header {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  padding: 0 0 var(--unself-space-3);
}
h3 {
  margin: 0;
  font-size: var(--unself-font-size-sm);
  font-weight: 600;
}
.count {
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
}

.error {
  margin: 0 0 var(--unself-space-3);
  padding: var(--unself-space-2) var(--unself-space-3);
  border-radius: var(--unself-radius-md);
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-danger);
  background: var(--unself-color-danger-soft);
}

.list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-4);
}

.meta {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
}
.author {
  color: var(--unself-color-text);
  font-weight: 500;
}
.body {
  margin: var(--unself-space-1) 0 0;
  font-size: var(--unself-font-size-sm);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.tombstone {
  color: var(--unself-color-text-tertiary);
  font-style: italic;
}

.quote {
  display: flex;
  align-items: flex-start;
  gap: var(--unself-space-2);
  background: var(--unself-color-bg);
  border-left: 3px solid var(--unself-color-primary);
  border-radius: var(--unself-radius-sm);
  padding: var(--unself-space-2) var(--unself-space-3);
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-secondary);
  animation: quote-pop var(--unself-duration-normal) var(--unself-ease-out);
}
@keyframes quote-pop {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.quote-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}

.empty {
  color: var(--unself-color-text-tertiary);
  font-size: var(--unself-font-size-sm);
}

.link {
  display: inline-flex;
  align-items: center;
  margin-left: auto;
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  color: var(--unself-color-text-tertiary);
  cursor: pointer;
}
.link:hover {
  color: var(--unself-color-danger);
}

.compose {
  border-top: 1px solid var(--unself-color-border);
  margin-top: var(--unself-space-4);
  padding-top: var(--unself-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-2);
}

textarea {
  font: inherit;
  font-size: var(--unself-font-size-sm);
  resize: vertical;
  padding: var(--unself-space-2);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-surface);
  color: var(--unself-color-text);
}
textarea:focus-visible {
  outline: none;
  box-shadow: var(--unself-focus-ring);
}

.submit {
  align-self: flex-end;
}

@media (max-width: 640px) {
  .comments {
    padding: var(--unself-space-4) 0;
  }
  .compose {
    margin-top: var(--unself-space-3);
    padding-top: var(--unself-space-3);
  }
}
@media (prefers-reduced-motion: reduce) {
  * {
    transition: none;
    animation: none;
  }
}
</style>
