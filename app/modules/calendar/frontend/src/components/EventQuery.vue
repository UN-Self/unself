<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import 'temporal-polyfill/global'
import { Check, Link2, LogOut, MoreHorizontal, Plus, Search, Trash2, X } from 'lucide-vue-next'
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import EventCalendar from './EventCalendar.vue'
import EventCardFields from './EventCardFields.vue'
import EventEditorDialog from './EventEditorDialog.vue'
import ICalSubscription from './ICalSubscription.vue'
import {
  ApiError,
  AuthExpiredError,
  deleteEvent,
  fetchEvent,
  listEvents,
  respondEventInvite,
  shareEvent,
  type CalendarEvent,
  type CalendarItem,
  type EventAttendee,
} from '../lib/api'
import { listMembers } from '../lib/directory'
import type { DirectoryMember } from '../lib/directory'

/** 页面时区：浏览器本地时区；识别不出来按 UTC，不写死某个城市。 */
const QUERY_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
})()

/** 一条日程在界面上的四种身份：我发的 / 待同意 / 已接受别人分享 / 划线。 */
type ItemKind = 'owner' | 'pending' | 'accepted' | 'struck'

const items = ref<CalendarItem[]>([])
const status = ref<'loading' | 'ready' | 'failed' | 'expired'>('loading')
const queryError = ref('查询日程失败，请重试。')
const keyword = ref('')
const menuOpen = ref(false)
const menuRoot = ref<HTMLElement | null>(null)

/** 只剩新建走弹窗（点格子给时段）；编辑在详情卡里就地改。 */
const createSpan = ref<{ startAt: number; endAt: number } | null>(null)

const selected = ref<CalendarItem | null>(null)
const detail = ref<CalendarEvent | null>(null)
/** 参与人名单：能看这条日程的人都拿得到（发布者与被邀请者同一份），缺省就整块不渲染。 */
const attendees = ref<EventAttendee[]>([])
/**
 * 成员名录：参与人条目只有 userId，头像和显示名按 userId 从这里查。
 * 只拉一次全名单（量小）；拉不到就没有条目，界面退首字母圈 + userId。
 */
const members = ref<Map<string, DirectoryMember>>(new Map())
let membersTried = false
const shareUrl = ref('')
const shareInput = ref<HTMLInputElement | null>(null)
const actionBusy = ref(false)
const actionError = ref('')

let requestId = 0
let detailRequestId = 0
let lastRange: { from: number; to: number } | null = null

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: QUERY_ZONE, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

function formatTime(item: CalendarItem): string {
  if (item.event.allDay) {
    const dateOf = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms)
      .toZonedDateTimeISO(item.event.timezone).toPlainDate().toString()
    const first = dateOf(item.occurrenceStartAt)
    const last = dateOf(item.occurrenceEndAt - 1)
    return `${first === last ? first : `${first} 至 ${last}`} · 全天`
  }
  return timeFormat.formatRange(item.occurrenceStartAt, item.occurrenceEndAt)
}

/** 划线优先，其次看是不是别人分享的、我接受了没有。 */
function kindOf(item: CalendarItem): ItemKind {
  if (item.struck) return 'struck'
  if (item.relation === 'shared') return item.shareState === 'accepted' ? 'accepted' : 'pending'
  return 'owner'
}

const selectedKind = ref<ItemKind>('owner')

async function runQuery(): Promise<void> {
  if (!lastRange) return
  const id = ++requestId
  status.value = 'loading'
  try {
    const result = await listEvents({ ...lastRange, keyword: keyword.value.trim() || undefined })
    if (id !== requestId) return
    items.value = result.events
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

async function select(item: CalendarItem): Promise<void> {
  selected.value = item
  selectedKind.value = kindOf(item)
  detail.value = item.event
  attendees.value = []
  shareUrl.value = ''
  actionError.value = ''
  // 名单全员可见，各视角都要名录来对名字头像（发起者与参与人都是）
  void loadMembers()
  await loadDetail(item)
}

/** 拉一次全名单建 map；没权限或挂了就留着空表，不再重试（避免每开一次卡都打一次失败请求）。 */
async function loadMembers(): Promise<void> {
  if (membersTried) return
  membersTried = true
  try {
    const list = await listMembers('')
    members.value = new Map(list.map((member) => [member.id, member]))
  } catch {
    /* 降级：头像退首字母、名字退 userId */
  }
}

/**
 * 取一次详情：列表里那份已经够显示，再取是为了拿到最新改动（含参与人名单与各人表态）。
 * 取不到（已删/已替换）就留在列表那份。
 */
async function loadDetail(item: CalendarItem): Promise<void> {
  const id = ++detailRequestId
  try {
    const fresh = await fetchEvent(item.eventId)
    if (id !== detailRequestId) return
    detail.value = fresh.event
    attendees.value = fresh.attendees ?? []
  } catch {
    /* 401 由列表的登录过期提示统一处理，其它情况列表那份就是全部信息 */
  }
}

function openCreate(span: { startAt: number; endAt: number }): void {
  createSpan.value = span
}

function openCreateFromToolbar(): void {
  // 工具栏新建：默认落在当前可见区间第一天的 9 点，一小时
  const startAt = new Date()
  startAt.setHours(9, 0, 0, 0)
  openCreate({ startAt: startAt.getTime(), endAt: startAt.getTime() + 3_600_000 })
}

async function onCreated(): Promise<void> {
  createSpan.value = null
  await runQuery()
}

/** 卡片脏态由子组件上报：动作排把删除换成取消+保存（脏态下的破坏性操作只留一条路）。 */
const cardDirty = ref(false)
const cardFields = ref<InstanceType<typeof EventCardFields> | null>(null)
function cancelCard(): void {
  cardFields.value?.discard()
  cardDirty.value = false
}
function saveCard(): void {
  void cardFields.value?.save()
}

/** 全部存好了（内容 + 参与人差量）：列表再对一次，卡片留着、不重开。 */
function onInlineSaved(): void {
  void runQuery()
}

/**
 * 内容已落库（参与人可能还没发完）：先把新 id 与内容接到手上——卡片不重开，重试还在原处；
 * 顺带把列表重拉一遍，改期换了 id 之后关掉卡片，网格上也不会留着旧内容。
 */
function onInlinePatched(event: CalendarEvent): void {
  detail.value = event
  if (selected.value) {
    selected.value = {
      ...selected.value,
      eventId: event.id,
      event,
      occurrenceStartAt: event.startAt,
      occurrenceEndAt: event.endAt,
    }
  }
  void runQuery()
}

function fail(error: unknown): void {
  if (error instanceof AuthExpiredError) {
    status.value = 'expired'
    return
  }
  actionError.value = error instanceof ApiError && error.code === 'forbidden'
    ? '没有权限改这条日程'
    : '操作失败，请重试'
}

/** 待同意：接受或拒绝；已接受者退出也是回复拒绝。接受后刷新列表（变成正常共享条目），拒绝/退出后从日历消失。 */
async function respond(state: 'accepted' | 'declined'): Promise<void> {
  const item = selected.value
  if (!item) return
  actionBusy.value = true
  actionError.value = ''
  try {
    await respondEventInvite(item.eventId, state)
    closeDetail()
    await runQuery()
  } catch (error) {
    fail(error)
  } finally {
    actionBusy.value = false
  }
}

/** 删除：自己发的 → 对方那边变划线；划线态 → 只摘掉自己这条。已接受者退出走 respond('declined')。 */
async function remove(): Promise<void> {
  const item = selected.value
  if (!item) return
  actionBusy.value = true
  actionError.value = ''
  try {
    await deleteEvent(item.eventId)
    closeDetail()
    await runQuery()
  } catch (error) {
    fail(error)
  } finally {
    actionBusy.value = false
  }
}

async function copyShare(): Promise<void> {
  const item = selected.value
  if (!item) return
  actionBusy.value = true
  actionError.value = ''
  try {
    const { url } = await shareEvent(item.eventId)
    shareUrl.value = url
    try {
      await navigator.clipboard.writeText(url)
    } catch {
      // 自动复制失败就把链接亮出来让人手选
      await nextTick()
      shareInput.value?.focus()
      shareInput.value?.select()
    }
  } catch (error) {
    fail(error)
  } finally {
    actionBusy.value = false
  }
}

function closeDetail(): void {
  ++detailRequestId
  selected.value = null
  detail.value = null
  attendees.value = []
  shareUrl.value = ''
  actionError.value = ''
}

function selectShareInput(): void {
  shareInput.value?.select()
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
        :events="items"
        :timezone="QUERY_ZONE"
        @select="select"
        @range="onRange"
        @slot="openCreate"
      />

      <aside v-if="selected && detail" class="card" aria-label="日程详情">
        <button type="button" class="close" aria-label="关闭" @click="closeDetail">
          <X :size="16" aria-hidden="true" />
        </button>

        <EventCardFields
          ref="cardFields"
          :event="detail"
          :time-label="selected ? formatTime(selected) : ''"
          :attendees="attendees"
          :members="members"
          :struck="selectedKind === 'struck'"
          :editable="selectedKind === 'owner'"
          @saved="onInlineSaved"
          @patched="onInlinePatched"
          @dirty-change="cardDirty = $event"
          @auth-expired="status = 'expired'"
        >
          <template #actions>
            <div v-if="shareUrl" class="share">
              <input
                ref="shareInput"
                :value="shareUrl"
                aria-label="分享链接"
                readonly
                autocomplete="off"
                spellcheck="false"
                @focus="selectShareInput"
              />
            </div>

            <p v-if="actionError" class="card-note err" role="alert">{{ actionError }}</p>

            <div class="card-actions">
              <template v-if="selectedKind === 'owner'">
                <button type="button" class="card-button" :disabled="actionBusy" @click="copyShare">
                  <Link2 :size="14" aria-hidden="true" />
                  复制链接
                </button>
                <button
                  v-if="cardDirty"
                  type="button"
                  class="card-button"
                  :disabled="actionBusy"
                  @click="cancelCard"
                >
                  <X :size="14" aria-hidden="true" />
                  取消
                </button>
                <button
                  v-else
                  type="button"
                  class="card-button danger"
                  :disabled="actionBusy"
                  @click="remove"
                >
                  <Trash2 :size="14" aria-hidden="true" />
                  删除
                </button>
                <button
                  v-if="cardDirty"
                  type="button"
                  class="card-button primary"
                  :disabled="actionBusy"
                  @click="saveCard"
                >
                  保存
                </button>
              </template>
              <template v-else-if="selectedKind === 'pending'">
                <button type="button" class="card-button" :disabled="actionBusy" @click="respond('accepted')">
                  <Check :size="14" aria-hidden="true" />
                  接受
                </button>
                <button type="button" class="card-button danger" :disabled="actionBusy" @click="respond('declined')">
                  <X :size="14" aria-hidden="true" />
                  拒绝
                </button>
              </template>
              <template v-else-if="selectedKind === 'accepted'">
                <button type="button" class="card-button danger" :disabled="actionBusy" @click="respond('declined')">
                  <LogOut :size="14" aria-hidden="true" />
                  退出
                </button>
              </template>
              <template v-else>
                <button type="button" class="card-button danger" :disabled="actionBusy" @click="remove">
                  <Trash2 :size="14" aria-hidden="true" />
                  删除
                </button>
              </template>
            </div>
          </template>
        </EventCardFields>
      </aside>
    </div>

    <EventEditorDialog
      v-if="createSpan"
      mode="create"
      :event="null"
      :initial-start-at="createSpan.startAt"
      :initial-end-at="createSpan.endAt"
      :timezone="QUERY_ZONE"
      @close="createSpan = null"
      @saved="onCreated"
      @auth-expired="status = 'expired'"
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

.card-note {
  margin: 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
}

.share { margin-block-start: var(--unself-space-3); }

.share input {
  box-sizing: border-box;
  inline-size: 100%;
  font: inherit;
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-secondary);
  background: var(--unself-color-bg);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-1) var(--unself-space-2);
  cursor: text;
}

.card-actions {
  display: flex;
  flex-wrap: wrap;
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
.card-button:disabled { opacity: 0.6; cursor: default; }
.card-button.danger { color: var(--unself-color-danger); }

/* 保存按钮：主色实底，脏态时接在取消旁 */
.card-button.primary {
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  border-color: var(--unself-color-primary);
}
.card-button.primary:hover { background: var(--unself-color-primary-hover); }
.card-button.danger:hover { background: var(--unself-color-danger-soft); }

@media (max-width: 600px) {
  .toolbar { padding: var(--unself-space-2) var(--unself-space-2) 0; }
  .search input { inline-size: 96px; }
  .canvas { margin: var(--unself-space-2); }
  .card { inset-inline: var(--unself-space-2); inline-size: auto; }
}

/* 手机：详情卡贴底铺满宽，内容长了卡片自己滚（浮条在里面贴住可见底边） */
@media (max-width: 480px) {
  .card {
    inset-inline: 0;
    inset-block-start: auto;
    inset-block-end: 0;
    inline-size: auto;
    max-block-size: 86%;
    overflow-y: auto;
    border-end-start-radius: 0;
    border-end-end-radius: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .search, .icon-button, .new-button, .card-button { transition: none; }
}
</style>
