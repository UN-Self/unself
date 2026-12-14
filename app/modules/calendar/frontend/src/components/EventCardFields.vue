<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { CalendarDays, Check, ChevronDown, MapPin, X } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CalendarEvent, EventAttendee, EventInput } from '../lib/api'
import {
  ApiError,
  AuthExpiredError,
  EventGoneError,
  inviteEvent,
  patchEvent,
  removeAttendee,
} from '../lib/api'
import { listMembers } from '../lib/directory'
import type { DirectoryMember } from '../lib/directory'
import { fromZonedInput, toZonedInput } from '../lib/time'
import DateRangeField from './DateRangeField.vue'
import TimeField from './TimeField.vue'

/**
 * 详情卡的身子：标题 / 时间 / 参与人 / 地点 / 描述。
 * 默认只读，点哪一项才开哪一项的编辑态（一次只开一项，失焦只收输入态、改动不丢）；
 * 卡片上只要有未保存改动，底部就浮一条「放弃 / 保存」，保存＝整卡一次提交。
 * 动作按钮（复制链接 / 删除 / 接受 / 拒绝）由 EventQuery 从 #actions 插进来，这里不管。
 */
const props = defineProps<{
  event: CalendarEvent
  /** 只读态那行时间的文案：出现时间由 EventQuery 算（它是列表项的事）。 */
  timeLabel: string
  attendees: EventAttendee[]
  members: Map<string, DirectoryMember>
  struck: boolean
  editable: boolean
}>()
const emit = defineEmits<{
  saved: [event: CalendarEvent]
  patched: [event: CalendarEvent]
  authExpired: []
}>()

type Field = 'title' | 'time' | 'description' | 'attendees' | 'location'

const root = ref<HTMLElement | null>(null)
const activeField = ref<Field | null>(null)

/** 落库口径的基线：保存后回写，脏检查一律跟它比。 */
interface Snapshot {
  title: string
  description: string | null
  location: string | null
  allDay: boolean
  startAt: number
  endAt: number
}

const zone = computed(() => props.event.timezone)

function snapshotOf(event: CalendarEvent): Snapshot {
  return {
    title: event.title,
    description: event.description?.trim() ? event.description : null,
    location: event.location?.trim() ? event.location : null,
    allDay: event.allDay,
    startAt: event.startAt,
    endAt: event.endAt,
  }
}

const base = ref<Snapshot>(snapshotOf(props.event))

const title = ref('')
const description = ref('')
const location = ref('')
const allDay = ref(false)
const startDate = ref('')
const startTime = ref('')
const endDate = ref('')
const endTime = ref('')
const titleInput = ref<HTMLInputElement | null>(null)
const lineInput = ref<HTMLInputElement | null>(null)
const descInput = ref<HTMLTextAreaElement | null>(null)

const timeFormat = computed(() => new Intl.DateTimeFormat('zh-CN', {
  timeZone: zone.value, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
}))

/** 全天按整天存：起止都落在该时区的 00:00，结束那天也算在内。 */
function resolveTimes(): { startAt: number; endAt: number } | null {
  if (allDay.value) {
    const from = fromZonedInput(`${startDate.value}T00:00`, zone.value)
    const to = fromZonedInput(`${endDate.value}T00:00`, zone.value)
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null
    return { startAt: from, endAt: to <= from ? from + 86_400_000 : to + 86_400_000 }
  }
  const from = fromZonedInput(`${startDate.value}T${startTime.value}`, zone.value)
  const to = fromZonedInput(`${endDate.value}T${endTime.value}`, zone.value)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null
  return { startAt: from, endAt: to }
}

function syncContentDraft(): void {
  title.value = base.value.title
  description.value = base.value.description ?? ''
  location.value = base.value.location ?? ''
  allDay.value = base.value.allDay
  const start = toZonedInput(base.value.startAt, zone.value)
  // 全天存的结束是「末日的次日 0 点」，回填时要退回末日
  const end = base.value.allDay
    ? toZonedInput(base.value.endAt - 1, zone.value)
    : toZonedInput(base.value.endAt, zone.value)
  startDate.value = start.slice(0, 10)
  startTime.value = start.slice(11, 16)
  endDate.value = end.slice(0, 10)
  endTime.value = end.slice(11, 16)
}

syncContentDraft()

const timesDirty = computed(() => {
  const times = resolveTimes()
  if (!times) return false
  return allDay.value !== base.value.allDay
    || times.startAt !== base.value.startAt
    || times.endAt !== base.value.endAt
})

const contentDirty = computed(() => {
  if (title.value !== base.value.title) return true
  if ((description.value.trim() ? description.value : null) !== base.value.description) return true
  if ((location.value.trim() ? location.value : null) !== base.value.location) return true
  return timesDirty.value
})

/* ── 参与人：标签 + 多选 combobox（照 EventEditorDialog 的那套） ───────── */

const draft = ref<DirectoryMember[]>([])
const baseline = ref<Set<string>>(new Set())
/** 人从标签上摘掉后就不在 draft 里了，失败报名字还得靠这份。 */
const knownNames = new Map<string, string>()
const broken = ref<string[]>([])

const attendeeDirty = computed(() => {
  const baseIds = baseline.value
  if (draft.value.some((person) => !baseIds.has(person.id))) return true
  for (const id of baseIds) {
    if (!draft.value.some((person) => person.id === id)) return true
  }
  return false
})

const dirty = computed(() => contentDirty.value || attendeeDirty.value)

const stateById = computed(() => new Map(props.attendees.map((item) => [item.userId, item.state])))

/** 显示名与头像以名录为准，名录里没有就用点选时拿到的那份。 */
const chips = computed(() => draft.value.map((person) => {
  const known = props.members.get(person.id)
  return {
    id: person.id,
    name: known?.displayName?.trim() || person.displayName?.trim() || person.id,
    avatarUrl: known?.avatarUrl ?? person.avatarUrl ?? null,
  }
}))

function initialOf(name: string): string {
  return name.slice(0, 1).toUpperCase()
}

function markBroken(id: string): void {
  if (!broken.value.includes(id)) broken.value = [...broken.value, id]
}

function attendeeLabel(state: EventAttendee['state']): string {
  if (state === 'accepted') return '已接受'
  if (state === 'declined') return '已拒绝'
  return '待回应'
}

/** 回填：详情接口只回 userId，名字头像去名录里对；对不上就用 id 顶着显示。 */
function applyAttendees(list: EventAttendee[]): void {
  baseline.value = new Set(list.map((item) => item.userId))
  draft.value = list.map(
    (item) => props.members.get(item.userId)
      ?? { id: item.userId, displayName: null, avatarUrl: null },
  )
  for (const person of draft.value) knownNames.set(person.id, person.displayName?.trim() || person.id)
}

const participantIds = computed(() => new Set(draft.value.map((person) => person.id)))
const query = ref('')
const options = ref<DirectoryMember[]>([])
const comboOpen = ref(false)
const active = ref(-1)
const loading = ref(false)
const listError = ref('')
const comboInput = ref<HTMLInputElement | null>(null)
const comboBox = ref<HTMLElement | null>(null)

const DEBOUNCE_MS = 250
let timer: ReturnType<typeof setTimeout> | null = null
let reqId = 0

async function loadDirectory(keyword: string): Promise<void> {
  const my = ++reqId
  loading.value = true
  try {
    const list = await listMembers(keyword)
    if (my !== reqId) return
    options.value = list.filter((member) => !participantIds.value.has(member.id))
    listError.value = ''
    active.value = options.value.length ? 0 : -1
  } catch (err) {
    if (my !== reqId) return
    options.value = []
    listError.value = err instanceof Error ? err.message : '读取成员名单失败'
    active.value = -1
  } finally {
    if (my === reqId) loading.value = false
  }
}

function schedule(keyword: string): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void loadDirectory(keyword), DEBOUNCE_MS)
}

function expandCombo(): void {
  if (timer) clearTimeout(timer)
  comboOpen.value = true
  void loadDirectory(query.value)
}

function collapseCombo(): void {
  if (timer) clearTimeout(timer)
  timer = null
  comboOpen.value = false
}

/** 点选：加标签、清输入，下拉保持开着可连选。 */
function pick(member: DirectoryMember): void {
  if (!participantIds.value.has(member.id)) {
    draft.value = [...draft.value, member]
    knownNames.set(member.id, member.displayName?.trim() || member.id)
  }
  query.value = ''
  options.value = options.value.filter((item) => item.id !== member.id)
  active.value = options.value.length ? 0 : -1
  comboInput.value?.focus()
}

function dropParticipant(id: string): void {
  draft.value = draft.value.filter((person) => person.id !== id)
}

function onComboKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (comboOpen.value) collapseCombo()
    return
  }
  if (!comboOpen.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      expandCombo()
    }
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    active.value = options.value.length ? (active.value + 1) % options.value.length : -1
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    active.value = options.value.length ? (active.value - 1 + options.value.length) % options.value.length : -1
    return
  }
  if (event.key === 'Enter' && active.value >= 0) {
    event.preventDefault()
    const member = options.value[active.value]
    if (member) pick(member)
  }
}

watch(query, (value) => schedule(value))

/* ── 开 / 收某一项 ─────────────────────────────────────────────────── */

function activate(field: Field): void {
  if (!props.editable) return
  if (activeField.value === field) return
  activeField.value = field
  if (field === 'title') void nextTick(() => titleInput.value?.focus())
  if (field === 'location') void nextTick(() => lineInput.value?.focus())
  if (field === 'description') void nextTick(() => descInput.value?.focus())
  if (field === 'attendees') {
    expandCombo()
    void nextTick(() => comboInput.value?.focus())
  }
}

/** 失焦只收输入态，改动留在 draft 里，脏检查会把它算进保存条。 */
function collapseField(field: Field): void {
  if (activeField.value === field) activeField.value = null
}

const timeDisplay = computed(() => {
  if (!timesDirty.value) return props.timeLabel
  const times = resolveTimes()
  if (!times) return props.timeLabel
  if (allDay.value) {
    const span = startDate.value === endDate.value ? startDate.value : `${startDate.value} 至 ${endDate.value}`
    return `${span} · 全天`
  }
  return timeFormat.value.formatRange(times.startAt, times.endAt)
})

/* ── 保存：整卡一次提交 ─────────────────────────────────────────────── */

const saving = ref(false)
const error = ref('')
const failedInvites = ref<string[]>([])
const failedRemovals = ref<string[]>([])

function describe(err: unknown): string {
  if (err instanceof ApiError) {
    const messages: Record<string, string> = {
      title_required: '标题不能为空',
      title_too_long: '标题最多 200 字',
      start_must_be_before_end: '结束时间要晚于开始时间',
      timezone_invalid: '时区不可用',
      forbidden: '只有发布者可以改这条日程',
    }
    return (err.code && messages[err.code]) ?? err.message
  }
  return '保存失败，请重试'
}

/**
 * 一次保存＝一条日程 + 一组人：
 * 内容变了才 patch（改期在后端是再发一条新事件，旧那条变被替换）；人按基线算差量——
 * 基线之外的发邀请、基线上已不在标签里的摘关系。成功一笔记一笔基线，
 * 失败的不动，所以重试只补没成的，成功的不重发。
 */
async function save(): Promise<void> {
  if (!props.editable || saving.value) return
  error.value = ''
  failedInvites.value = []
  failedRemovals.value = []
  if (!title.value.trim()) {
    error.value = '标题不能为空'
    activate('title')
    return
  }
  const times = resolveTimes()
  if (!times) {
    error.value = '时间格式不对'
    return
  }
  if (times.startAt >= times.endAt) {
    error.value = '结束时间要晚于开始时间'
    return
  }
  saving.value = true
  try {
    let event = props.event
    let eventId = props.event.id
    if (contentDirty.value) {
      const payload: EventInput = {
        title: title.value,
        description: description.value.trim() ? description.value : null,
        location: location.value.trim() ? location.value : null,
        startAt: times.startAt,
        endAt: times.endAt,
        allDay: allDay.value,
        timezone: zone.value,
      }
      const result = await patchEvent(eventId, payload)
      event = result.event
      eventId = result.event.id
      // 改期换了 id：先把新 id 记下来（这不算换卡片），内容局部回写
      shownId = eventId
      base.value = snapshotOf(event)
      syncContentDraft()
      // 参与人的差量还没发完：新 id 先交给外面，卡片不重挂，重试还在原处
      emit('patched', event)
    }

    const current = participantIds.value
    const toInvite = chips.value.filter((person) => !baseline.value.has(person.id))
    const toRemove = [...baseline.value].filter((id) => !current.has(id))
    const invitesFailed: string[] = []
    const removalsFailed: string[] = []

    for (const person of toInvite) {
      try {
        await inviteEvent(eventId, person.id)
        baseline.value.add(person.id)
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          emit('authExpired')
          return
        }
        invitesFailed.push(person.name)
      }
    }

    for (const id of toRemove) {
      try {
        await removeAttendee(eventId, id)
        baseline.value.delete(id)
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          emit('authExpired')
          return
        }
        removalsFailed.push(knownNames.get(id) ?? id)
      }
    }

    // 日程已落地：把没成的人列出来，卡片不关，人可以重试或放弃
    if (invitesFailed.length > 0 || removalsFailed.length > 0) {
      failedInvites.value = invitesFailed
      failedRemovals.value = removalsFailed
      return
    }

    activeField.value = null
    emit('saved', event)
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      emit('authExpired')
      return
    }
    if (err instanceof EventGoneError) {
      error.value = '这条日程已经不在了'
      return
    }
    error.value = describe(err)
  } finally {
    saving.value = false
  }
}

/** 放弃：内容回到基线，人回到基线名单，整卡回只读。 */
function discard(): void {
  error.value = ''
  failedInvites.value = []
  failedRemovals.value = []
  syncContentDraft()
  draft.value = [...baseline.value].map(
    (id) => props.members.get(id) ?? { id, displayName: knownNames.get(id) ?? null, avatarUrl: null },
  )
  activeField.value = null
  collapseCombo()
}

/* ── 事件与名单的外部变化 ─────────────────────────────────────────── */

/** 手上这张是哪条：换了一条就是重开卡片，脏态归零；同一条只刷新内容。 */
let shownId = props.event.id

/** 换成另一条日程：内容、参与人、报错一起从头来（未保存的改动跟关卡片一样丢掉）。 */
function resetFor(next: CalendarEvent): void {
  base.value = snapshotOf(next)
  syncContentDraft()
  applyAttendees(props.attendees)
  activeField.value = null
  collapseCombo()
  error.value = ''
  failedInvites.value = []
  failedRemovals.value = []
}

/** 详情重新拉回来／保存回写：没脏才覆盖，脏着就留住用户手上的改动。 */
watch(() => props.event, (next) => {
  if (next.id !== shownId) {
    shownId = next.id
    resetFor(next)
    return
  }
  if (dirty.value) return
  base.value = snapshotOf(next)
  syncContentDraft()
})

watch(() => props.attendees, (list) => {
  if (attendeeDirty.value) return
  applyAttendees(list)
}, { immediate: true })

function onDocMousedown(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Node)) return
  if (root.value?.contains(target)) {
    // 卡片里点了别的行：先收下拉；那一行自己的 click 会开它的编辑态
    if (comboOpen.value && !(comboBox.value?.contains(target) ?? false)) collapseCombo()
    return
  }
  // 点卡外面：收掉当前项的编辑态（改动留在 draft 里）
  activeField.value = null
  collapseCombo()
}

/** Esc：有项在编辑就先收那一项；都没有而卡片脏，就撤回全部改动。 */
function onDocKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !props.editable) return
  const target = event.target
  // 新建弹窗开着时 Esc 归弹窗管（弹窗有 role=dialog）
  if (target instanceof Element && target.closest('[role="dialog"]')) return
  if (activeField.value !== null) {
    activeField.value = null
    collapseCombo()
    return
  }
  if (dirty.value) discard()
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMousedown)
  document.addEventListener('keydown', onDocKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown)
  document.removeEventListener('keydown', onDocKeydown)
  if (timer) clearTimeout(timer)
})
</script>

<template>
  <div ref="root" class="fields">
    <!-- 第 1 组：标题 -->
    <section class="group">
      <input
      v-if="editable && activeField === 'title'"
      ref="titleInput"
      v-model="title"
      class="title-input"
      type="text"
      aria-label="标题"
      maxlength="200"
      @blur="collapseField('title')"
    />
    <h2
      v-else
      class="title"
      :class="{ struck, editable }"
      :tabindex="editable ? 0 : undefined"
      :role="editable ? 'button' : undefined"
      @click="activate('title')"
      @keydown.enter.prevent="activate('title')"
    >{{ title }}</h2>
    </section>

    <!-- 第 2 组：时间 + 全天 -->
    <section class="group">
      <div v-if="editable && activeField === 'time'" class="time-editor">
      <DateRangeField v-model:start="startDate" v-model:end="endDate" :timezone="zone" />
      <template v-if="!allDay">
        <TimeField v-model="startTime" />
        <span class="dash">–</span>
        <TimeField v-model="endTime" />
      </template>
      <label class="all-day">
        <input v-model="allDay" type="checkbox" />
        全天
      </label>
    </div>
    <p
      v-else
      class="card-line"
      :class="{ editable }"
      :tabindex="editable ? 0 : undefined"
      :role="editable ? 'button' : undefined"
      @click="activate('time')"
      @keydown.enter.prevent="activate('time')"
    >
      <CalendarDays :size="14" aria-hidden="true" />
      <span>{{ timeDisplay }}</span>
    </p>
    </section>

    <!-- 第 3 组：参与人 -->
    <section class="group">
      <div v-if="editable || chips.length" class="attendees">
      <p class="attendees-title">参与人</p>

      <div v-if="editable && activeField === 'attendees'" ref="comboBox" class="combo">
        <div class="stream">
          <span v-for="person in chips" :key="person.id" class="chip">
            <img
              v-if="person.avatarUrl && !broken.includes(person.id)"
              class="chip-avatar"
              :src="person.avatarUrl"
              alt=""
              aria-hidden="true"
              @error="markBroken(person.id)"
            />
            <span v-else class="chip-avatar avatar-initial" aria-hidden="true">{{ initialOf(person.name) }}</span>
            <span class="chip-name">{{ person.name }}</span>
            <button
              type="button"
              class="chip-x"
              :aria-label="`移除 ${person.name}`"
              @mousedown.stop.prevent
              @click="dropParticipant(person.id)"
            >
              <X :size="12" aria-hidden="true" />
            </button>
          </span>
          <input
            ref="comboInput"
            v-model="query"
            class="combo-input"
            type="text"
            role="combobox"
            :placeholder="chips.length ? '' : '参与人'"
            :aria-label="chips.length ? '再添加参与人' : '参与人'"
            aria-autocomplete="list"
            aria-controls="card-attendees"
            :aria-expanded="comboOpen"
            :aria-activedescendant="comboOpen && active >= 0 ? `card-attendee-${active}` : undefined"
            autocomplete="off"
            spellcheck="false"
            @focus="expandCombo"
            @mousedown.stop
            @keydown="onComboKeydown"
          />
        </div>
        <button
          type="button"
          class="combo-toggle"
          :aria-label="comboOpen ? '收起参与人列表' : '展开参与人列表'"
          :aria-expanded="comboOpen"
          @mousedown.prevent.stop
          @click="comboOpen ? collapseCombo() : expandCombo()"
        >
          <ChevronDown :size="14" class="chevron" :class="{ 'is-open': comboOpen }" aria-hidden="true" />
        </button>

        <ul v-if="comboOpen" id="card-attendees" class="options" role="listbox" aria-label="参与人">
          <li
            v-for="(member, index) in options"
            :id="`card-attendee-${index}`"
            :key="member.id"
            class="option"
            :class="{ 'is-active': index === active }"
            role="option"
            :aria-selected="index === active"
            @mousedown.stop.prevent="pick(member)"
            @mousemove="active = index"
          >
            <img
              v-if="member.avatarUrl && !broken.includes(member.id)"
              class="chip-avatar"
              :src="member.avatarUrl"
              alt=""
              aria-hidden="true"
              @error="markBroken(member.id)"
            />
            <span v-else class="chip-avatar avatar-initial" aria-hidden="true">
              {{ initialOf(member.displayName?.trim() || member.id) }}
            </span>
            <span class="chip-name">{{ member.displayName?.trim() || member.id }}</span>
          </li>
          <li v-if="loading" class="empty" role="presentation" @mousedown.stop.prevent>读取中…</li>
          <li v-else-if="options.length === 0" class="empty" role="presentation" @mousedown.stop.prevent>
            {{ listError || (query.trim() ? '没有匹配的成员' : '没有可邀请的成员') }}
          </li>
        </ul>
      </div>

      <div
        v-else
        class="attendee-list"
        :class="{ editable: editable }"
        :tabindex="editable ? 0 : undefined"
        :role="editable ? 'button' : undefined"
        @click="activate('attendees')"
        @keydown.enter.prevent="activate('attendees')"
      >
        <div v-for="person in chips" :key="person.id" class="attendee">
          <span class="attendee-avatar" :class="{ 'is-declined': stateById.get(person.id) === 'declined' }">
            <img
              v-if="person.avatarUrl && !broken.includes(person.id)"
              class="attendee-avatar-img"
              :src="person.avatarUrl"
              alt=""
              aria-hidden="true"
              @error="markBroken(person.id)"
            />
            <span v-else class="attendee-avatar-initial" aria-hidden="true">{{ initialOf(person.name) }}</span>
            <span
              v-if="stateById.get(person.id) === 'accepted'"
              class="attendee-badge is-accepted"
              role="img"
              :aria-label="attendeeLabel('accepted')"
              :title="attendeeLabel('accepted')"
            >
              <Check :size="10" aria-hidden="true" />
            </span>
            <span
              v-else-if="stateById.get(person.id) === 'declined'"
              class="attendee-badge is-declined"
              role="img"
              :aria-label="attendeeLabel('declined')"
              :title="attendeeLabel('declined')"
            >
              <X :size="10" aria-hidden="true" />
            </span>
            <span
              v-else-if="stateById.get(person.id) === 'pending'"
              class="attendee-badge is-pending"
              role="img"
              :aria-label="attendeeLabel('pending')"
              :title="attendeeLabel('pending')"
            />
          </span>
          <span class="attendee-name">{{ person.name }}</span>
        </div>
        <p v-if="editable && chips.length === 0" class="attendee-empty">点这里加参与人</p>
      </div>
      </div>
    </section>

    <!-- 第 4 组：描述 + 地点 -->
    <section class="group">
      <textarea
      v-if="editable && activeField === 'description'"
      ref="descInput"
      v-model="description"
      class="desc-input"
      rows="3"
      placeholder="添加描述"
      aria-label="描述"
      @blur="collapseField('description')"
    />
    <p
      v-else-if="description || editable"
      class="card-body"
      :class="{ editable, placeholder: !description }"
      :tabindex="editable ? 0 : undefined"
      :role="editable ? 'button' : undefined"
      @click="activate('description')"
      @keydown.enter.prevent="activate('description')"
    >{{ description || '点这里写描述' }}</p>

    <input
      v-if="editable && activeField === 'location'"
      v-model="location"
      class="line-input"
      type="text"
      aria-label="地点"
      maxlength="200"
      placeholder="添加地点"
      @blur="collapseField('location')"
    />
    <p
      v-else
      class="card-line"
      :class="{ editable, placeholder: !location }"
      :tabindex="editable ? 0 : undefined"
      :role="editable ? 'button' : undefined"
      @click="activate('location')"
      @keydown.enter.prevent="activate('location')"
    >
      <MapPin :size="14" aria-hidden="true" />
      <span>{{ location || '点这里写地点' }}</span>
    </p>
    </section>

    <slot name="actions" />

    <p v-if="error" class="save-error" role="alert">{{ error }}</p>
    <p v-else-if="failedInvites.length || failedRemovals.length" class="save-error" role="alert">
      日程已保存，
      <template v-if="failedInvites.length">
        没邀请成功：<span class="fail-name">{{ failedInvites.join('、') }}</span>
      </template>
      <template v-if="failedInvites.length && failedRemovals.length">；</template>
      <template v-if="failedRemovals.length">
        没能移除：<span class="fail-name">{{ failedRemovals.join('、') }}</span>
      </template>
      。点「保存」可重试
    </p>

    <div v-if="editable && dirty" class="dirty-bar">
      <button type="button" class="bar-ghost" :disabled="saving" @click="discard">放弃</button>
      <span class="bar-spacer" />
      <button type="button" class="bar-primary" :disabled="saving" @click="save">
        {{ saving ? '保存中…' : '保存' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.fields { min-inline-size: 0; }

.title {
  margin: 0 var(--unself-space-6) var(--unself-space-2) 0;
  font-size: var(--unself-font-size-lg);
  font-weight: 600;
  color: var(--unself-color-text);
}

.title.struck {
  color: var(--unself-color-text-tertiary);
  text-decoration: line-through;
}

.title.editable:hover { color: var(--unself-color-primary); }
.title:focus-visible { outline: 2px solid var(--unself-color-primary); outline-offset: 2px; border-radius: var(--unself-radius-sm); }

.title-input {
  box-sizing: border-box;
  inline-size: 100%;
  margin: 0 0 var(--unself-space-2);
  padding: 0 0 var(--unself-space-1);
  font: inherit;
  font-size: var(--unself-font-size-lg);
  font-weight: 600;
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  border-block-end: 1px solid var(--unself-color-primary);
  outline: none;
}

/* 地点输入：与描述输入同一口径的单行版 */
.line-input {
  box-sizing: border-box;
  inline-size: 100%;
  margin: 0;
  padding: 0 0 var(--unself-space-1);
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  border-block-end: 1px solid var(--unself-color-primary);
  outline: none;
}

/* 大类分组：统一 padding，组间长横线分层 */
.group {
  padding-block: var(--unself-space-3);
  border-block-end: 1px solid var(--unself-color-border);
}
.group:first-child { padding-block-start: 0; }
.group:last-of-type { border-block-end: 0; padding-block-end: 0; }
.group :first-child { margin-block-start: 0; }
.card-line.placeholder span:last-child { color: var(--unself-color-text-tertiary); }

.card-line {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  margin: 0 0 var(--unself-space-1);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
}

.card-line.editable { cursor: pointer; }
.card-line.editable:hover { color: var(--unself-color-text); }

.card-line:focus-visible,
.card-body:focus-visible,
.attendee-list:focus-visible {
  outline: 2px solid var(--unself-color-primary);
  outline-offset: 2px;
  border-radius: var(--unself-radius-sm);
}

.time-editor {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--unself-space-2);
  margin-block-end: var(--unself-space-2);
}

.dash { color: var(--unself-color-text-tertiary); }

.all-day {
  display: flex;
  align-items: center;
  gap: var(--unself-space-1);
  accent-color: var(--unself-color-primary);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
  cursor: pointer;
}

.card-body {
  margin: var(--unself-space-2) 0 0;
  font-size: var(--unself-font-size-sm);
  line-height: 1.6;
  color: var(--unself-color-text);
  white-space: pre-wrap;
}

.card-body.editable { cursor: pointer; }
.card-body.placeholder { color: var(--unself-color-text-tertiary); }
.card-body.editable:hover { color: var(--unself-color-text); }

.desc-input {
  box-sizing: border-box;
  inline-size: 100%;
  margin-block-start: var(--unself-space-2);
  padding: var(--unself-space-1) var(--unself-space-2);
  font: inherit;
  font-size: var(--unself-font-size-sm);
  line-height: 1.6;
  color: var(--unself-color-text);
  background: var(--unself-color-bg);
  border: 1px solid var(--unself-color-primary);
  border-radius: var(--unself-radius-md);
  outline: none;
  resize: vertical;
}

.attendees { margin-block-start: var(--unself-space-2); }

.attendees-title {
  margin: 0 0 var(--unself-space-1);
  font-size: var(--unself-font-size-sm);
  font-weight: 500;
  color: var(--unself-color-text-secondary);
}

/* 名单长了自己滚，卡片高度不跟着长 */
.attendee-list {
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-2);
  max-block-size: 216px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.attendee-list.editable { cursor: pointer; padding: var(--unself-space-1); margin: calc(-1 * var(--unself-space-1)); border-radius: var(--unself-radius-md); }
.attendee-list.editable:hover { background: var(--unself-color-surface-hover); }

.attendee {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  font-size: var(--unself-font-size-sm);
}

.attendee-empty {
  margin: 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
}

/* 头像 24px 圆；角标绝对定位贴右下，用 surface 描边把两者分开 */
.attendee-avatar {
  position: relative;
  flex: none;
  inline-size: 24px;
  block-size: 24px;
  border-radius: var(--unself-radius-full);
}

.attendee-avatar-img {
  inline-size: 100%;
  block-size: 100%;
  border-radius: inherit;
  object-fit: cover;
}

.attendee-avatar-initial {
  display: grid;
  place-items: center;
  inline-size: 100%;
  block-size: 100%;
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
  background: var(--unself-color-bg);
  border-radius: inherit;
}

/* 拒绝：头像本身压暗，角标不跟着淡 */
.attendee-avatar.is-declined .attendee-avatar-img,
.attendee-avatar.is-declined .attendee-avatar-initial { opacity: 0.5; }

.attendee-badge {
  position: absolute;
  inset-inline-end: -2px;
  inset-block-end: -2px;
  box-sizing: border-box;
  display: grid;
  place-items: center;
  inline-size: 12px;
  block-size: 12px;
  color: var(--unself-color-surface);
  border-radius: var(--unself-radius-full);
  box-shadow: 0 0 0 1.5px var(--unself-color-surface);
}

.attendee-badge.is-accepted { background: var(--unself-color-success); }
.attendee-badge.is-declined { background: var(--unself-color-danger); }

/* 待回应：只有一个灰点，不占图标 */
.attendee-badge.is-pending {
  inline-size: 8px;
  block-size: 8px;
  background: var(--unself-color-text-tertiary);
}

.attendee-name {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--unself-color-text-secondary);
}

/* 参与人编辑态：一行到底不换行——放不下横向滚，卡片高度不随选人变化 */
.combo {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--unself-space-1);
  min-inline-size: 0;
  padding: var(--unself-space-1) var(--unself-space-2);
  background: var(--unself-color-bg);
  border: 1px solid var(--unself-color-primary);
  border-radius: var(--unself-radius-md);
}

.stream {
  display: flex;
  flex: 1;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--unself-space-1);
  min-inline-size: 0;
  overflow-x: auto;
  scrollbar-width: thin;
}

.chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--unself-space-1);
  padding: 1px var(--unself-space-1);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-full);
}

.chip-avatar {
  flex: none;
  inline-size: 18px;
  block-size: 18px;
  border-radius: var(--unself-radius-full);
  object-fit: cover;
}

.chip-avatar.avatar-initial {
  font-size: var(--unself-font-size-2xs);
  color: var(--unself-color-text-tertiary);
  background: var(--unself-color-bg);
}

.chip-name {
  max-inline-size: 8em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
}

.combo-input {
  flex: 1 1 5em;
  inline-size: auto;
  min-inline-size: 2em;
  padding: var(--unself-space-1) 0;
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  outline: none;
}

.combo-input::placeholder { color: var(--unself-color-text-tertiary); }

.chip-x {
  display: grid;
  place-items: center;
  inline-size: 14px;
  block-size: 14px;
  color: var(--unself-color-text-tertiary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.chip-x:hover { color: var(--unself-color-text); background: var(--unself-color-surface-hover); }

.combo-toggle {
  flex: none;
  display: grid;
  place-items: center;
  inline-size: 20px;
  block-size: 20px;
  color: var(--unself-color-text-tertiary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.combo-toggle:hover { color: var(--unself-color-text); background: var(--unself-color-surface-hover); }

.chevron { transition: transform var(--unself-duration-fast) var(--unself-ease-out); }
.chevron.is-open { transform: rotate(180deg); }

.options {
  position: absolute;
  inset-inline: 0;
  inset-block-start: calc(100% + var(--unself-space-1));
  z-index: 3;
  max-block-size: 200px;
  overflow-y: auto;
  margin: 0;
  padding: var(--unself-space-1);
  list-style: none;
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  box-shadow: var(--unself-shadow-pop);
}

.option {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  padding: var(--unself-space-1) var(--unself-space-2);
  border-radius: var(--unself-radius-md);
  cursor: pointer;
}

.option.is-active { background: var(--unself-color-surface-hover); }

.empty {
  padding: var(--unself-space-2);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
}

.save-error {
  margin: var(--unself-space-2) 0 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-danger);
}

.fail-name { font-weight: 600; }

/* 底部浮条：手机上卡片可滚时贴住可见底边 */
.dirty-bar {
  position: sticky;
  inset-block-end: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  margin-block-start: var(--unself-space-3);
  padding: var(--unself-space-2);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  box-shadow: var(--unself-shadow-pop);
  animation: bar-in var(--unself-duration-fast) var(--unself-ease-out);
}

@keyframes bar-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: none; }
}

.bar-spacer { flex: 1; }

.bar-ghost,
.bar-primary {
  font: inherit;
  font-size: var(--unself-font-size-sm);
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-1) var(--unself-space-3);
  cursor: pointer;
  transition: background-color var(--unself-duration-fast) var(--unself-ease-out);
}

.bar-ghost {
  color: var(--unself-color-text);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
}

.bar-ghost:hover { background: var(--unself-color-surface-hover); }

.bar-primary {
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  border: 1px solid var(--unself-color-primary);
}

.bar-primary:hover { background: var(--unself-color-primary-hover); }
.bar-ghost:disabled,
.bar-primary:disabled { opacity: 0.6; cursor: default; }

@media (prefers-reduced-motion: reduce) {
  .chevron, .bar-ghost, .bar-primary { transition: none; }
  .dirty-bar { animation: none; }
}
</style>
