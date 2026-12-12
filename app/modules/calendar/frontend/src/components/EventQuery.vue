<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import 'temporal-polyfill/global'
import { CalendarDays, MoreHorizontal, Pencil, Plus, Search, X } from 'lucide-vue-next'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import ConflictDialog from './ConflictDialog.vue'
import EventCalendar from './EventCalendar.vue'
import EventEditorDialog from './EventEditorDialog.vue'
import ICalSubscription from './ICalSubscription.vue'
import type { CalendarEvent } from '../../../src/types'
import {
  ApiError,
  AuthExpiredError,
  VersionConflictError,
  fetchEvent,
  fetchEventOccurrences,
  patchEvent,
} from '../lib/api'
import { draftToPayload, type Draft } from '../lib/draft'
import type { EventOccurrence } from '../lib/query-api'

/** 页面时区：浏览器本地时区；识别不出来按 UTC，不写死某个城市。 */
const QUERY_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
})()

const events = ref<EventOccurrence[]>([])
const status = ref<'loading' | 'ready' | 'failed' | 'expired'>('loading')
const queryError = ref('查询日程失败，请重试。')
const keyword = ref('')
const menuOpen = ref(false)
const menuRoot = ref<HTMLElement | null>(null)

/** 弹窗：新建给时段，编辑给整条日程。 */
const editor = ref<
  | { mode: 'create'; startAt: number; endAt: number }
  | { mode: 'edit'; event: CalendarEvent }
  | null
>(null)
/** 撞车：等服务端最新值 + 我那版草稿，由人在「同意对方的 / 保留我的」之间选。 */
const conflict = ref<{ latest: CalendarEvent; actorName: string | null; draft: Draft } | null>(null)

const selected = ref<EventOccurrence | null>(null)
const detail = ref<CalendarEvent | null>(null)
const detailStatus = ref<'loading' | 'ready' | 'failed' | 'expired'>('ready')

let requestId = 0
let detailRequestId = 0
let lastRange: { from: number; to: number } | null = null

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: QUERY_ZONE, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

function formatTime(item: EventOccurrence): string {
  if (item.event.allDay) {
    const dateOf = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms)
      .toZonedDateTimeISO(item.event.timezone).toPlainDate().toString()
    const first = dateOf(item.occurrenceStartAt)
    const last = dateOf(item.occurrenceEndAt - 1)
    return `${first === last ? first : `${first} 至 ${last}`} · 全天`
  }
  return timeFormat.formatRange(item.occurrenceStartAt, item.occurrenceEndAt)
}

async function runQuery(): Promise<void> {
  if (!lastRange) return
  const id = ++requestId
  status.value = 'loading'
  try {
    const result = await fetchEventOccurrences({ ...lastRange, keyword: keyword.value.trim() || undefined })
    if (id !== requestId) return
    events.value = result.events
    status.value = 'ready'
  } catch (error) {
    if (id !== requestId) return
    queryError.value = error instanceof ApiError ? error.message : '查询日程失败，请重试。'
    status.value = error instanceof AuthExpiredError ? 'expired' : 'failed'
  }
}

function onRange(range: { from: number; to: number }): void {
  lastRange = range
  void runQuery()
}

async function select(item: EventOccurrence): Promise<void> {
  const id = ++detailRequestId
  selected.value = item
  detail.value = null
  detailStatus.value = 'loading'
  try {
    const event = await fetchEvent(item.eventId)
    if (id !== detailRequestId) return
    detail.value = event
    detailStatus.value = 'ready'
  } catch (error) {
    if (id !== detailRequestId) return
    detailStatus.value = error instanceof AuthExpiredError ? 'expired' : 'failed'
  }
}

function openCreate(span: { startAt: number; endAt: number }): void {
  editor.value = { mode: 'create', ...span }
}

function openCreateFromToolbar(): void {
  // 工具栏新建：默认落在当前可见区间第一天的 9 点，一小时
  const startAt = new Date()
  startAt.setHours(9, 0, 0, 0)
  openCreate({ startAt: startAt.getTime(), endAt: startAt.getTime() + 3_600_000 })
}

function openEdit(): void {
  if (!detail.value) return
  editor.value = { mode: 'edit', event: detail.value }
}

async function onSaved(): Promise<void> {
  editor.value = null
  closeDetail()
  await runQuery()
}

async function onDeleted(): Promise<void> {
  editor.value = null
  closeDetail()
  await runQuery()
}

/** 409：先把弹窗收掉，让人在对比面板上做决定。 */
function onConflict(payload: { latest: CalendarEvent; actorName: string | null; draft: Draft }): void {
  editor.value = null
  conflict.value = payload
}

/** 同意对方的：丢掉我的草稿，界面直接用服务端最新值。 */
async function acceptTheirs(): Promise<void> {
  conflict.value = null
  closeDetail()
  await runQuery()
}

/** 保留我的：拿服务端最新版本号重提交同一份草稿。 */
async function keepMine(): Promise<void> {
  const pending = conflict.value
  if (!pending) return
  const payload = draftToPayload(pending.draft, pending.latest.timezone)
  if (!payload) {
    conflict.value = null
    return
  }
  try {
    await patchEvent(pending.latest.id, { ...payload, baseVersion: pending.latest.version })
    conflict.value = null
    closeDetail()
    await runQuery()
  } catch (err) {
    if (err instanceof VersionConflictError) {
      conflict.value = { latest: err.event, actorName: err.actorName, draft: pending.draft }
      return
    }
    conflict.value = null
  }
}

function closeDetail(): void {
  ++detailRequestId
  selected.value = null
  detail.value = null
}

let keywordTimer: ReturnType<typeof setTimeout> | null = null
function onKeywordInput(): void {
  if (keywordTimer) clearTimeout(keywordTimer)
  keywordTimer = setTimeout(() => void runQuery(), 300)
}

function onDocumentClick(event: MouseEvent): void {
  if (!menuOpen.value) return
  if (menuRoot.value && !menuRoot.value.contains(event.target as Node)) menuOpen.value = false
}

onMounted(() => document.addEventListener('click', onDocumentClick))
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  if (keywordTimer) clearTimeout(keywordTimer)
})
</script>

<template>
  <div class="shell">
    <div class="toolbar">
      <h1 class="page-title">日历</h1>
      <div class="toolbar-actions">
        <label class="search">
          <Search :size="16" aria-hidden="true" />
          <input
            v-model="keyword"
            type="search"
            placeholder="搜索日程"
            aria-label="搜索日程"
            @input="onKeywordInput"
          />
        </label>
        <button type="button" class="new-button" @click="openCreateFromToolbar">
          <Plus :size="16" aria-hidden="true" />
          <span>新建</span>
        </button>
        <div ref="menuRoot" class="menu-root">
          <button
            type="button"
            class="icon-button"
            :aria-expanded="menuOpen"
            aria-label="更多"
            @click="menuOpen = !menuOpen"
          >
            <MoreHorizontal :size="18" aria-hidden="true" />
          </button>
          <div v-if="menuOpen" class="menu" role="dialog" aria-label="更多设置">
            <ICalSubscription />
          </div>
        </div>
      </div>
    </div>

    <p v-if="status === 'expired'" class="notice err" role="alert">登录已过期，请重新登录。</p>
    <p v-else-if="status === 'failed'" class="notice err" role="alert">
      {{ queryError }}
      <button type="button" class="text-button" @click="runQuery">重试</button>
    </p>

    <div class="canvas">
      <EventCalendar
        :events="events"
        :timezone="QUERY_ZONE"
        @select="select"
        @range="onRange"
        @slot="openCreate"
      />

      <aside v-if="selected" class="card" aria-label="日程详情">
        <button type="button" class="close" aria-label="关闭" @click="closeDetail">
          <X :size="16" aria-hidden="true" />
        </button>
        <p v-if="detailStatus === 'loading'" class="card-note">正在加载…</p>
        <p v-else-if="detailStatus === 'expired'" class="card-note err">登录已过期，请重新登录。</p>
        <p v-else-if="detailStatus === 'failed'" class="card-note err">加载日程详情失败。</p>
        <template v-else-if="detail">
          <h2 class="card-title">{{ detail.title }}</h2>
          <p class="card-line">
            <CalendarDays :size="14" aria-hidden="true" />
            <span>{{ selected ? formatTime(selected) : '' }}</span>
          </p>
          <p v-if="detail.location" class="card-line">{{ detail.location }}</p>
          <p v-if="detail.description" class="card-body">{{ detail.description }}</p>
          <p v-else class="card-note">没有描述</p>
          <div class="card-actions">
            <button type="button" class="card-button" @click="openEdit">
              <Pencil :size="14" aria-hidden="true" />
              编辑
            </button>
          </div>
        </template>
      </aside>
    </div>

    <EventEditorDialog
      v-if="editor"
      :mode="editor.mode"
      :event="editor.mode === 'edit' ? editor.event : null"
      :initial-start-at="editor.mode === 'create' ? editor.startAt : 0"
      :initial-end-at="editor.mode === 'create' ? editor.endAt : 0"
      :timezone="QUERY_ZONE"
      @close="editor = null"
      @saved="onSaved"
      @deleted="onDeleted"
      @conflict="onConflict"
      @auth-expired="status = 'expired'"
    />

    <ConflictDialog
      v-if="conflict"
      :latest="conflict.latest"
      :actor-name="conflict.actorName"
      :draft="conflict.draft"
      :timezone="conflict.latest.timezone"
      @accept-theirs="acceptTheirs"
      @keep-mine="keepMine"
      @close="conflict = null"
    />
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  flex-direction: column;
  block-size: 100%;
  min-block-size: 0;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--unself-space-2);
  padding: var(--unself-space-3) var(--unself-space-4) 0;
}

.page-title {
  margin: 0;
  font-size: var(--unself-font-size-xl);
  font-weight: 600;
  letter-spacing: -0.01em;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
}

.search {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  padding: 0 var(--unself-space-3);
  block-size: 34px;
  color: var(--unself-color-text-tertiary);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-full);
  transition: border-color var(--unself-duration-fast) var(--unself-ease-out);
}

.search:focus-within { border-color: var(--unself-color-primary); }

.search input {
  inline-size: 160px;
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  outline: none;
}

.search input::placeholder { color: var(--unself-color-text-tertiary); }

.new-button {
  display: flex;
  align-items: center;
  gap: var(--unself-space-1);
  block-size: 34px;
  padding: 0 var(--unself-space-3);
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  border: 1px solid var(--unself-color-primary);
  border-radius: var(--unself-radius-full);
  cursor: pointer;
  transition: background-color var(--unself-duration-fast) var(--unself-ease-out);
}

.new-button:hover { background: var(--unself-color-primary-hover); }

.menu-root { position: relative; }

.icon-button {
  display: grid;
  place-items: center;
  inline-size: 34px;
  block-size: 34px;
  color: var(--unself-color-text-secondary);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-full);
  cursor: pointer;
  transition: background-color var(--unself-duration-fast) var(--unself-ease-out);
}

.icon-button:hover { background: var(--unself-color-surface-hover); }
.icon-button[aria-expanded='true'] { background: var(--unself-color-surface-active); }

.menu {
  position: absolute;
  inset-inline-end: 0;
  inset-block-start: calc(100% + var(--unself-space-2));
  z-index: 2;
  inline-size: 320px;
  padding: var(--unself-space-4);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-lg);
  box-shadow: var(--unself-shadow-pop);
}

.canvas {
  position: relative;
  flex: 1;
  min-block-size: 0;
  margin: var(--unself-space-3) var(--unself-space-4) var(--unself-space-4);
  overflow: hidden;
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-lg);
}

.notice {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  margin: var(--unself-space-2) var(--unself-space-4) 0;
  padding: var(--unself-space-1) var(--unself-space-3);
  font-size: var(--unself-font-size-sm);
  background: var(--unself-color-danger-soft);
  border-radius: var(--unself-radius-md);
}

.err { color: var(--unself-color-danger); }

.text-button {
  font: inherit;
  font-size: inherit;
  color: var(--unself-color-primary);
  background: none;
  border: 0;
  cursor: pointer;
}

.card {
  position: absolute;
  inset-block-start: var(--unself-space-4);
  inset-inline-end: var(--unself-space-4);
  z-index: 1;
  inline-size: 300px;
  padding: var(--unself-space-4);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-lg);
  box-shadow: var(--unself-shadow-pop);
}

.close {
  position: absolute;
  inset-block-start: var(--unself-space-2);
  inset-inline-end: var(--unself-space-2);
  display: grid;
  place-items: center;
  inline-size: 28px;
  block-size: 28px;
  color: var(--unself-color-text-tertiary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.close:hover { background: var(--unself-color-surface-hover); }

.card-title {
  margin: 0 var(--unself-space-6) var(--unself-space-2) 0;
  font-size: var(--unself-font-size-lg);
  font-weight: 600;
  color: var(--unself-color-text);
}

.card-line {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  margin: 0 0 var(--unself-space-1);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
}

.card-body {
  margin: var(--unself-space-2) 0 0;
  font-size: var(--unself-font-size-sm);
  line-height: 1.6;
  color: var(--unself-color-text);
  white-space: pre-wrap;
}

.card-note {
  margin: 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
}

.card-actions {
  display: flex;
  gap: var(--unself-space-2);
  margin-block-start: var(--unself-space-4);
}

.card-button {
  display: flex;
  align-items: center;
  gap: var(--unself-space-1);
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-1) var(--unself-space-3);
  cursor: pointer;
  transition: background-color var(--unself-duration-fast) var(--unself-ease-out);
}

.card-button:hover { background: var(--unself-color-surface-hover); }
.card-button.danger { color: var(--unself-color-danger); }
.card-button.danger:hover { background: var(--unself-color-danger-soft); }

@media (max-width: 600px) {
  .toolbar { padding: var(--unself-space-2) var(--unself-space-2) 0; }
  .search input { inline-size: 96px; }
  .canvas { margin: var(--unself-space-2); }
  .card { inset-inline: var(--unself-space-2); inline-size: auto; }
}

@media (prefers-reduced-motion: reduce) {
  .search, .icon-button { transition: none; }
}
</style>
