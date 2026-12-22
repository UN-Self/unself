<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
/**
 * docs 模块应用壳（D7）：会话握手 → 列表页 ⇄ 编辑器。
 *
 * 这一层只做几件事：拿 token、在列表与编辑器之间切换、把失败兑成人话、
 * 以及在编辑器旁挂评论侧栏（D18：桌面侧栏 / 窄屏抽屉）。
 * 列表逻辑在 lib/docs-list-state.ts，编辑逻辑在 lib/use-docs-editor.ts，
 * 两个状态机都已有独立用例，这里不重复测。
 *
 * 新建（D19）：点「新建文档」只生成**本地草稿**（稳定客户端 id + version=0），
 * 不立即入库；首次保存才 POST /api/docs（带 id 幂等），列表此时才出现这篇文档。
 *
 * 后端五个接口（D5）已落地；dev 态仍可用 VITE_DOCS_MOCK=1 切到内存 mock 自证渲染，
 * 生产构建里这条分支被常量折叠剔除（import.meta.env.DEV 为 false）。
 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref } from 'vue'

import { ArrowLeft, MessageSquare, Share2 } from 'lucide-vue-next'

import UButton from '@unself/ui/button'
import UErrorCard from '@unself/ui/error-card'

import CommentPanel from './components/CommentPanel.vue'
import DocsList from './components/DocsList.vue'
import SharePanel from './components/SharePanel.vue'
import { DocsApiError, createHttpDocsApi, type DocsApi } from './lib/docs-api'
import { createHttpDocsListApi, type DocsListApi } from './lib/docs-list-api'
import { createHttpCommentsApi, type CommentsApi } from './lib/docs-comments-api'
import { createHttpShareApi, type ShareApi } from './lib/docs-share-api'
import { createMockCommentsApi, createMockDocsApi, createMockShareApi } from './lib/docs-api-mock'
import {
  applyAppended,
  applyCreated,
  applyDeleteFailed,
  applyDeleted,
  applyLoadFailed,
  applyLoaded,
  beginDelete,
  beginLoad,
  beginRefresh,
  canLoadMore,
  createListState,
  PAGE_LIMIT,
  type ListState,
} from './lib/docs-list-state'
import { createDocsSession, HANDSHAKE_TIMEOUT_MS, type DocsSession } from './lib/docs-session'
import { DRAFT_VERSION, errorText, type AccessLevel, type Doc } from './lib/docs-types'

/** 编辑器（CodeMirror）按需加载：列表/预览首屏不背编辑器体积。 */
const DocsEditor = defineAsyncComponent(() => import('./components/DocsEditor.vue'))

/** 当前视图：列表 or 某一篇文档。 */
type View = { kind: 'list' } | { kind: 'editor'; id: string }

const session = ref<DocsSession | null>(null)
const token = ref<string | null>(null)
const meId = ref('')
const handshakeState = ref<'pending' | 'ready' | 'failed'>('pending')
const handshakeError = ref('')

const listState = ref<ListState>(createListState())
const view = ref<View>({ kind: 'list' })
const currentDoc = ref<Doc | null>(null)
const editorLoading = ref(false)
const editorError = ref('')

/** D18：从编辑器「评论所选」带过来的引用文本。 */
const quoteText = ref<string | null>(null)
/** D18：窄屏评论抽屉的开合（宽屏恒显示侧栏，此开关不生效）。 */
const commentsOpen = ref(false)
/** 共享面板开合（仅 owner 可见；桌面侧栏 / 窄屏抽屉，照评论侧栏形态）。 */
const shareOpen = ref(false)
interface DocsEditorExpose {
  hasUnsaved(): boolean
  takeSelection(): string
}
const editorRef = ref<DocsEditorExpose | null>(null)
/** 壳卸载前确认的清理句柄（§8）：有未保存内容时回 unmount-cancel。 */
let unsubscribeBeforeUnmount: (() => void) | null = null

/** dev 态可用 mock 自证渲染；生产构建里这段被常量折叠掉。 */
const useMock = import.meta.env.DEV && import.meta.env.VITE_DOCS_MOCK === '1'

const docsApi: DocsApi = useMock
  ? createMockDocsApi()
  : createHttpDocsApi({ getToken: () => token.value })

const listApi: DocsListApi = useMock
  ? mockListApi()
  : createHttpDocsListApi({ getToken: () => token.value })

const commentsApi: CommentsApi = useMock
  ? createMockCommentsApi()
  : createHttpCommentsApi({ getToken: () => token.value })

const shareApi: ShareApi = useMock
  ? createMockShareApi()
  : createHttpShareApi({ getToken: () => token.value })

/** mock 态：列表与编辑器共享同一份内存数据，避免两个 mock 各说各话。 */
function mockListApi(): DocsListApi {
  const mock = docsApi as ReturnType<typeof createMockDocsApi>
  return {
    async listDocs() {
      return { items: [mock.current()], hasMore: false }
    },
    async createDoc() {
      return mock.current()
    },
    async deleteDoc() {
      throw new DocsApiError('forbidden', 403)
    },
  }
}

/** 稳定客户端 id（D19）：服务端按它做幂等，重试不会建出两条记录。 */
function newClientId(): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  return uuid ?? `doc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function errorMessageOf(error: unknown): string {
  if (error instanceof DocsApiError) {
    // 与列表页同一张翻译表（docs-types.ts）：未知码兜底成通用文案
    return errorText(error.code)
  }
  return '网络不可用，请稍后重试。'
}

async function loadFirstPage(): Promise<void> {
  listState.value = beginLoad(listState.value)
  try {
    const page = await listApi.listDocs({ limit: PAGE_LIMIT, offset: 0 })
    listState.value = applyLoaded(listState.value, page)
  } catch (error) {
    listState.value = applyLoadFailed(
      listState.value,
      error instanceof DocsApiError ? error.code : 'unknown',
    )
  }
}

async function loadMore(): Promise<void> {
  if (!canLoadMore(listState.value)) return
  listState.value = beginLoad(listState.value)
  try {
    const page = await listApi.listDocs({
      limit: PAGE_LIMIT,
      offset: listState.value.nextOffset,
    })
    listState.value = applyAppended(listState.value, page)
  } catch (error) {
    listState.value = applyLoadFailed(
      listState.value,
      error instanceof DocsApiError ? error.code : 'unknown',
    )
  }
}

/**
 * 新建（D19）：只生成本地草稿并直接进编辑器，不产生服务端记录。
 * 草稿用稳定客户端 id；首次保存时 useDocsEditor 走 POST（幂等）。
 */
function createDoc(): void {
  const now = new Date().toISOString()
  const draft: Doc = {
    id: newClientId(),
    title: '未命名文档',
    content: '',
    ownerId: meId.value,
    version: DRAFT_VERSION,
    createdAt: now,
    updatedAt: now,
    role: 'owner',
  }
  view.value = { kind: 'editor', id: draft.id }
  currentDoc.value = draft
  editorError.value = ''
  editorLoading.value = false
  quoteText.value = null
  shareOpen.value = false
}

/** 草稿首次落库成功：换成服务端行（version≥1），并把这行插进列表（按 id 去重）。 */
function onDraftCreated(doc: Doc): void {
  currentDoc.value = doc
  listState.value = applyCreated(listState.value, doc)
}

async function deleteDoc(id: string): Promise<void> {
  listState.value = beginDelete(listState.value, id)
  try {
    await listApi.deleteDoc(id)
    listState.value = applyDeleted(listState.value, id)
  } catch (error) {
    listState.value = applyDeleteFailed(
      listState.value,
      id,
      error instanceof DocsApiError ? error.code : 'unknown',
    )
  }
}

async function openDoc(id: string): Promise<void> {
  view.value = { kind: 'editor', id }
  currentDoc.value = null
  editorError.value = ''
  editorLoading.value = true
  quoteText.value = null
  commentsOpen.value = false
  shareOpen.value = false
  try {
    currentDoc.value = await docsApi.getDoc(id)
  } catch (error) {
    editorError.value = errorMessageOf(error)
  } finally {
    editorLoading.value = false
  }
}

function backToList(): void {
  // 只有编辑器真的挂着未保存内容时才拦（保存完成后返回不该再问一遍）；
  // 加载失败/加载中没有编辑器实例，直接返回不弹问句。
  const unsaved = editorRef.value?.hasUnsaved() ?? false
  if (unsaved && !globalThis.confirm('返回列表？编辑器里未保存的修改会丢失。')) return
  view.value = { kind: 'list' }
  currentDoc.value = null
  quoteText.value = null
  commentsOpen.value = false
  shareOpen.value = false
  // 有数据时原地刷新，不切骨架（避免整页闪空）
  listState.value = beginRefresh(listState.value)
  void refresh()
}

/** 返回列表后的刷新：保留已有条目，失败只报错不清空。 */
async function refresh(): Promise<void> {
  try {
    const page = await listApi.listDocs({ limit: PAGE_LIMIT, offset: 0 })
    listState.value = applyLoaded(listState.value, page)
  } catch (error) {
    listState.value = applyLoadFailed(
      listState.value,
      error instanceof DocsApiError ? error.code : 'unknown',
    )
  }
}

/** D18：编辑器选中文字 → 引用进评论框，并（窄屏）顺手打开抽屉。 */
function onQuote(text: string): void {
  quoteText.value = text
  commentsOpen.value = true
  shareOpen.value = false
}

/** D18 窄屏：从页头进评论时，把编辑器当前选区一并带成引用。 */
function openComments(): void {
  const selected = editorRef.value?.takeSelection() ?? ''
  if (selected !== '') quoteText.value = selected
  commentsOpen.value = true
  shareOpen.value = false
}

/** D17：打开共享面板（仅 owner 可触发；窄屏与评论抽屉互斥）。 */
function openShare(): void {
  shareOpen.value = true
  commentsOpen.value = false
}

function closeDrawers(): void {
  commentsOpen.value = false
  shareOpen.value = false
}

/** access 切换成功：把文档行里的共享面同步成新值。 */
function onAccessChange(next: AccessLevel): void {
  if (currentDoc.value !== null) currentDoc.value = { ...currentDoc.value, access: next }
}

const listVisible = computed(() => view.value.kind === 'list')
/** 草稿未入库前没有评论可挂（评论端点的 :id 还不存在）。 */
const commentsVisible = computed(
  () => currentDoc.value !== null && currentDoc.value.version !== DRAFT_VERSION,
)
/** 共享入口仅 owner 可见；草稿尚未落库没有可共享的服务端文档。 */
const shareVisible = computed(
  () =>
    currentDoc.value !== null &&
    currentDoc.value.role === 'owner' &&
    currentDoc.value.version !== DRAFT_VERSION,
)

onMounted(async () => {
  // mock 自证态（仅 dev + VITE_DOCS_MOCK=1）：无壳可握手，直接发假身份进列表。
  // u_1 与 docs-api-mock 的 ownerId 对齐；假 token 只占位，mock API 不读它。
  if (useMock) {
    token.value = 'dev-mock-token'
    meId.value = 'u_1'
    handshakeState.value = 'ready'
    await loadFirstPage()
    return
  }
  const created = createDocsSession({ moduleId: 'docs' })
  session.value = created
  // 与返回列表同一套未保存判断：编辑器有脏稿/保存中 → 拒绝壳卸载（§8）
  unsubscribeBeforeUnmount = created.onBeforeUnmount(() => !(editorRef.value?.hasUnsaved() ?? false))
  try {
    await created.handshake(HANDSHAKE_TIMEOUT_MS)
    token.value = created.getToken()
    meId.value = created.getUserId()
    handshakeState.value = 'ready'
    await loadFirstPage()
  } catch (error) {
    handshakeState.value = 'failed'
    handshakeError.value = error instanceof Error ? error.message : '连接失败'
  }
})

onBeforeUnmount(() => {
  unsubscribeBeforeUnmount?.()
  unsubscribeBeforeUnmount = null
  session.value?.dispose()
})
</script>

<template>
  <main class="docs-app">
    <div v-if="handshakeState === 'pending'" class="center" data-test="handshake-pending">
      正在连接工作台…
    </div>

    <div v-else-if="handshakeState === 'failed'" class="center" data-test="handshake-failed">
      <UErrorCard title="无法打开文档模块" :message="handshakeError" />
      <p class="fail-hint">请刷新页面；若持续失败，联系管理员检查模块接入。</p>
    </div>

    <template v-else>
      <DocsList
        v-if="listVisible"
        :state="listState"
        :me-id="meId"
        @open="openDoc"
        @create="createDoc"
        @delete="deleteDoc"
        @retry="loadFirstPage"
        @load-more="loadMore"
      />

      <section v-else class="editor-view">
        <!-- 加载/失败态没有编辑器标题栏：返回胶囊单独一行，否则这两种状态没有出口 -->
        <UButton
          v-if="!currentDoc"
          variant="outline"
          size="sm"
          class="back-pill back-fallback"
          data-test="back-to-list"
          @click="backToList"
        >
          <ArrowLeft :size="14" aria-hidden="true" />
          返回列表
        </UButton>

        <p v-if="editorLoading" class="center" data-test="editor-loading">正在打开文档…</p>
        <p v-else-if="editorError" class="center error" role="alert" data-test="editor-error">
          {{ editorError }}
        </p>

        <div v-else-if="currentDoc" class="editor-body">
          <div class="editor-main">
            <DocsEditor
              ref="editorRef"
              :doc="currentDoc"
              :api="docsApi"
              @quote="onQuote"
              @created="onDraftCreated"
            >
              <template #leading>
                <UButton
                  variant="outline"
                  size="sm"
                  class="back-pill"
                  data-test="back-to-list"
                  @click="backToList"
                >
                  <ArrowLeft :size="14" aria-hidden="true" />
                  返回列表
                </UButton>
              </template>
              <template #actions>
                <!-- 共享仅 owner 有入口（D17） -->
                <UButton
                  v-if="shareVisible"
                  variant="outline"
                  size="sm"
                  data-test="open-share"
                  title="共享这份文档"
                  @click="openShare"
                >
                  <Share2 :size="14" aria-hidden="true" />
                  共享
                </UButton>
                <!-- 窄屏：评论抽屉入口（宽屏有常显侧栏，按钮隐藏） -->
                <UButton
                  v-if="commentsVisible"
                  variant="outline"
                  size="sm"
                  class="only-narrow"
                  data-test="open-comments"
                  title="查看与发表评论"
                  @click="openComments"
                >
                  <MessageSquare :size="14" aria-hidden="true" />
                  评论
                </UButton>
              </template>
            </DocsEditor>
          </div>

          <div v-if="shareVisible && shareOpen" class="share-wrap" :class="{ open: shareOpen }">
            <SharePanel
              :doc-id="currentDoc.id"
              :api="shareApi"
              :me-id="meId"
              :role="currentDoc.role"
              :access="currentDoc.access ?? 'private'"
              @update:access="onAccessChange"
              @close="shareOpen = false"
            />
          </div>

          <div v-if="commentsVisible" class="comments-wrap" :class="{ open: commentsOpen }">
            <CommentPanel
              :doc-id="currentDoc.id"
              :api="commentsApi"
              :me-id="meId"
              :can-delete-all="currentDoc.role === 'owner'"
              :quote="quoteText"
              @clear="quoteText = null"
            />
          </div>

          <div
            v-if="(commentsOpen && commentsVisible) || (shareVisible && shareOpen)"
            class="comments-backdrop"
            data-test="comments-backdrop"
            @click="closeDrawers"
          />
        </div>
      </section>
    </template>
  </main>
</template>

<style scoped>
.docs-app {
  height: 100%;
  background: var(--unself-color-bg);
  color: var(--unself-color-text);
}
.center {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--unself-space-2);
  height: 100%;
  margin: 0;
  padding: var(--unself-space-6);
  text-align: center;
  color: var(--unself-color-text-secondary);
}
.fail-hint {
  margin: 0;
  font-size: var(--unself-font-size-sm);
}
.error {
  color: var(--unself-color-danger);
}
.editor-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
}
/* 编辑器 + 评论侧栏（D18）：桌面左右分栏 */
.editor-body {
  display: flex;
  align-items: stretch;
  gap: var(--unself-space-3);
  flex: 1;
  min-height: 0;
  padding: var(--unself-space-3) var(--unself-space-4);
}
.editor-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.comments-wrap {
  flex: 0 0 20rem;
  width: 20rem;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.comments-wrap > :deep(*) {
  flex: 1;
  min-height: 0;
}
.share-wrap {
  flex: 0 0 20rem;
  width: 20rem;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.share-wrap > :deep(*) {
  flex: 1;
  min-height: 0;
}
.comments-backdrop {
  display: none;
}
/* 胶囊形返回按钮：UButton 的圆角在自身 scoped 块里，这里用父级提一级压过去。 */
.docs-app .back-pill {
  border-radius: var(--unself-radius-full);
}
/* 加载/失败态没有编辑器 header，胶囊自成一行。 */
.back-fallback {
  align-self: flex-start;
  margin: var(--unself-space-3) var(--unself-space-4) 0;
}
/* 页头补充按钮只在窄屏出现（宽屏有常显侧栏） */
.only-narrow {
  display: none;
}

/* 窄屏（<900px）：侧栏收成右侧抽屉，页头出现「评论」入口（D18） */
@media (max-width: 899px) {
  .only-narrow {
    display: inline-flex;
  }
  .editor-body {
    padding: var(--unself-space-2) var(--unself-space-3);
  }
  .comments-wrap,
  .share-wrap {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 30;
    width: min(22rem, 100vw);
    flex: none;
    transform: translateX(100%);
    transition: transform var(--unself-duration-normal) var(--unself-ease-out);
    padding: var(--unself-space-3);
    background: var(--unself-color-bg);
  }
  .comments-wrap.open,
  .share-wrap.open {
    transform: none;
  }
  .comments-backdrop {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 20;
    background: var(--unself-color-scrim);
  }
}
</style>
