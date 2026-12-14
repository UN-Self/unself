<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { AlignLeft, ChevronDown, Clock, MapPin, Users, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CalendarEvent, EventInput } from '../lib/api'
import {
  ApiError,
  AuthExpiredError,
  EventGoneError,
  createEvent,
  fetchEvent,
  inviteEvent,
  patchEvent,
  removeAttendee,
} from '../lib/api'
import { currentUserId, listMembers } from '../lib/directory'
import type { DirectoryMember } from '../lib/directory'
import DateRangeField from './DateRangeField.vue'
import TimeField from './TimeField.vue'
import { fromZonedInput, toZonedInput } from '../lib/time'

/**
 * 新建 / 编辑日程弹窗（照飞书那套：标题一行、参与人一行、时间一行、地点一行、描述一行，底部取消 + 保存）。
 * 没有多余的说明文字——控件自己在说自己在干什么。
 * 邀请不再是独立弹窗：参与人就是这张表单里的一个字段行，保存时连同日程一起落。
 */
const props = defineProps<{
  mode: 'create' | 'edit'
  event: CalendarEvent | null
  initialStartAt: number
  initialEndAt: number
  timezone: string
}>()
const emit = defineEmits<{
  close: []
  saved: [event: CalendarEvent]
  authExpired: []
}>()

const base = props.event
const zone = base?.timezone ?? props.timezone
const startAt = base?.startAt ?? props.initialStartAt
const endAt = base?.endAt ?? props.initialEndAt

const title = ref(base?.title ?? '')
const description = ref(base?.description ?? '')
const location = ref(base?.location ?? '')
const allDay = ref(base?.allDay ?? false)
const startDate = ref(toZonedInput(startAt, zone).slice(0, 10))
const startTime = ref(toZonedInput(startAt, zone).slice(11, 16))
const endDate = ref(toZonedInput(endAt, zone).slice(0, 10))
const endTime = ref(toZonedInput(endAt, zone).slice(11, 16))
const titleInput = ref<HTMLInputElement | null>(null)
const saving = ref(false)
const error = ref('')

const isEdit = computed(() => props.mode === 'edit')

/* ── 参与人字段行 ─────────────────────────────────────────────────────────
 * 多选 combobox：点输入框或 ▾ 展开，打字防抖筛，点选加标签、下拉不关可连选，
 * 点外面收起，Esc 先收下拉。名单来自 core 的成员目录（模块面 acl，已排除自己）。
 * 表单只管增删；谁待回应谁已接受是详情卡的事，这里不显示状态。
 */

/** 当前参与人（标签顺序 = 点选顺序，回填的排在最前）。 */
const participants = ref<DirectoryMember[]>([])
const participantIds = computed(() => new Set(participants.value.map((member) => member.id)))

/**
 * 基线：事件上现挂着的人（新建时为空）。保存时按它算差量——多出来的发邀请、少掉的摘关系；
 * 发成功 / 摘成功就改基线，失败的不动，所以重试只补没成的，成功的不重发。
 */
let baseline = new Set<string>()
/** 本次打开表单里已经落库的那条事件 id：重试不再重复新建。 */
let savedEventId: string | null = null
/** userId → 显示名：人被摘掉后就不在 participants 里了，失败报名字还得靠这份。 */
const knownNames = new Map<string, string>()

const query = ref('')
const options = ref<DirectoryMember[]>([])
const open = ref(false)
const active = ref(-1)
const loading = ref(false)
const listError = ref('')
const comboInput = ref<HTMLInputElement | null>(null)
const comboBox = ref<HTMLDivElement | null>(null)
/** 头像加载失败的人：退回首字母圈，别留个破图。 */
const brokenAvatars = ref<string[]>([])

const DEBOUNCE_MS = 250
let timer: ReturnType<typeof setTimeout> | null = null
let reqId = 0

function labelOf(member: DirectoryMember): string {
  return member.displayName?.trim() || member.id
}

function initialOf(member: DirectoryMember): string {
  return labelOf(member).slice(0, 1).toUpperCase()
}

function markAvatarBroken(id: string): void {
  if (!brokenAvatars.value.includes(id)) brokenAvatars.value = [...brokenAvatars.value, id]
}

async function loadMembers(keyword: string): Promise<void> {
  const my = ++reqId
  loading.value = true
  try {
    const list = await listMembers(keyword)
    if (my !== reqId) return
    const selfId = currentUserId()
    options.value = list.filter(
      (member) => member.id !== selfId && !participantIds.value.has(member.id),
    )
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
  timer = setTimeout(() => void loadMembers(keyword), DEBOUNCE_MS)
}

/** 展开下拉：拉一次当前关键词的名单。 */
function expand(): void {
  if (timer) clearTimeout(timer)
  open.value = true
  void loadMembers(query.value)
}

function collapse(): void {
  if (timer) clearTimeout(timer)
  timer = null
  open.value = false
}

/** 点选：加标签、清输入，下拉保持开着可连选；已选过的不重复进。 */
function pick(member: DirectoryMember): void {
  if (!participantIds.value.has(member.id)) {
    participants.value = [...participants.value, member]
    knownNames.set(member.id, labelOf(member))
  }
  query.value = ''
  options.value = options.value.filter((item) => item.id !== member.id)
  active.value = options.value.length ? 0 : -1
  comboInput.value?.focus()
}

function removeParticipant(member: DirectoryMember): void {
  participants.value = participants.value.filter((item) => item.id !== member.id)
}

/** 点组件外任意区域收起下拉（选人那下 mousedown 已被 prevent，不会落到这里）。 */
function onDocMousedown(event: MouseEvent): void {
  if (!open.value) return
  if (comboBox.value && event.target instanceof Node && comboBox.value.contains(event.target)) return
  collapse()
}

watch(query, (value) => {
  schedule(value)
})

function onInputKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (open.value) collapse()
    return
  }
  if (!open.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      expand()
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

/** 焦点不在输入框时的 Esc：只负责收下拉，弹窗不跟着关（时间选择器各管各的）。 */
function onPanelEscape(): void {
  if (open.value) collapse()
}

/**
 * 编辑时回填参与人：详情接口（组织者视角）回 attendees，只有 userId，
 * 显示名与头像再去成员名录里对一次；对不上就用 id 顶着显示，不影响增删。
 */
async function loadAttendees(id: string): Promise<void> {
  try {
    const detail = await fetchEvent(id)
    const list = detail.attendees ?? []
    if (list.length === 0) return
    let directory: DirectoryMember[] = []
    try {
      directory = await listMembers('')
    } catch {
      /* 名录读不到就先拿 id 顶名字，增删照样可用 */
    }
    const byId = new Map(directory.map((member) => [member.id, member]))
    const backfilled = list.map(
      (attendee) =>
        byId.get(attendee.userId) ?? { id: attendee.userId, displayName: null, avatarUrl: null },
    )
    // 回填期间用户已经点选的人接在后面，别丢
    const picked = participants.value.filter(
      (member) => !backfilled.some((item) => item.id === member.id),
    )
    participants.value = [...backfilled, ...picked]
    for (const member of backfilled) knownNames.set(member.id, labelOf(member))
    baseline = new Set(list.map((attendee) => attendee.userId))
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      emit('authExpired')
      return
    }
    if (err instanceof EventGoneError) {
      error.value = '这条日程已经不在了'
      return
    }
    error.value = '参与人名单没读出来，可以照常改这条日程'
  }
}

// iframe 里 autofocus 属性会被浏览器拒（控制台报 blocked），改成挂载后自己聚焦
onMounted(() => {
  titleInput.value?.focus()
  document.addEventListener('mousedown', onDocMousedown)
  if (props.mode === 'edit' && props.event) void loadAttendees(props.event.id)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown)
  if (timer) clearTimeout(timer)
})

// 改开始日期时把结束日期一起带走，免得出现「结束早于开始」这种非得回头再修的状态
watch(startDate, (value) => {
  if (endDate.value < value) endDate.value = value
})

/** 全天日程按整天存：起止都落在该时区的 00:00。 */
function resolveTimes(): { startAt: number; endAt: number } | null {
  if (allDay.value) {
    const from = fromZonedInput(`${startDate.value}T00:00`, zone)
    const to = fromZonedInput(`${endDate.value}T00:00`, zone)
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null
    // 飞书式全天：结束日期当天也算在内，落到次日 0 点
    return { startAt: from, endAt: to <= from ? from + 86_400_000 : to + 86_400_000 }
  }
  const from = fromZonedInput(`${startDate.value}T${startTime.value}`, zone)
  const to = fromZonedInput(`${endDate.value}T${endTime.value}`, zone)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null
  return { startAt: from, endAt: to }
}

function describe(error: unknown): string {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      title_required: '标题不能为空',
      title_too_long: '标题最多 200 字',
      start_must_be_before_end: '结束时间要晚于开始时间',
      timezone_invalid: '时区不可用',
      forbidden: '只有发布者可以改这条日程',
    }
    return (error.code && messages[error.code]) ?? error.message
  }
  return '保存失败，请重试'
}

/**
 * 落库：编辑改（patch）、新建建（create）。一次保存里只建一次——
 * 新建成功后若有人邀请失败，重试走的是同一事件的 patch，不会再建第二条；
 * 内容没变时后端原样回这条，改了则会替换并把人带过去。
 */
async function persist(payload: EventInput): Promise<CalendarEvent> {
  const target = savedEventId ?? (isEdit.value && base ? base.id : null)
  if (target) {
    const { event } = await patchEvent(target, payload)
    savedEventId = event.id
    return event
  }
  const { event } = await createEvent(payload)
  savedEventId = event.id
  return event
}

async function save(): Promise<void> {
  error.value = ''
  if (!title.value.trim()) {
    error.value = '标题不能为空'
    titleInput.value?.focus()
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
    const payload = {
      title: title.value,
      description: description.value.trim() ? description.value : null,
      location: location.value.trim() ? location.value : null,
      startAt: times.startAt,
      endAt: times.endAt,
      allDay: allDay.value,
      timezone: zone,
    }
    // 改期＝再发一条新事件（旧那条变成被替换），所以保存后拿到的是一条新 id
    const event = await persist(payload)

    // 差量：基线之外的人发邀请，基线上已不在选中里的人摘关系。
    // 成功一笔记一笔基线，失败的留着——重试只补没成的。
    const current = participantIds.value
    const toInvite = participants.value.filter((member) => !baseline.has(member.id))
    const toRemove = [...baseline].filter((userId) => !current.has(userId))
    const failedInvites: string[] = []
    const failedRemovals: string[] = []

    for (const member of toInvite) {
      try {
        await inviteEvent(event.id, member.id)
        baseline.add(member.id)
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          emit('authExpired')
          return
        }
        failedInvites.push(labelOf(member))
      }
    }

    for (const userId of toRemove) {
      try {
        await removeAttendee(event.id, userId)
        baseline.delete(userId)
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          emit('authExpired')
          return
        }
        failedRemovals.push(knownNames.get(userId) ?? userId)
      }
    }

    // 日程本身已经存下：把人没邀请成 / 没摘掉的列出来，弹窗不关，让用户重试或取消
    if (failedInvites.length > 0 || failedRemovals.length > 0) {
      const parts: string[] = []
      if (failedInvites.length > 0) parts.push(`没邀请成功：${failedInvites.join('、')}`)
      if (failedRemovals.length > 0) parts.push(`没能移除：${failedRemovals.join('、')}`)
      error.value = `日程已保存，${parts.join('；')}。点「保存」可重试`
      return
    }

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
</script>

<template>
  <div class="scrim" @click.self="emit('close')">
    <form class="panel" role="dialog" aria-labelledby="editor-heading" @submit.prevent="save" @keydown.esc="onPanelEscape">
      <button type="button" class="close" aria-label="关闭" @click="emit('close')">
        <X :size="18" aria-hidden="true" />
      </button>

      <h2 class="heading" id="editor-heading">{{ props.event ? '编辑日程' : '新建日程' }}</h2>

      <input
        ref="titleInput"
        v-model="title"
        class="title-input"
        type="text"
        placeholder="添加标题"
        aria-label="标题"
        maxlength="200"
      />

      <div class="row">
        <Users :size="16" class="icon" aria-hidden="true" />
        <div ref="comboBox" class="combo">
          <div class="stream">
            <span v-for="member in participants" :key="member.id" class="chip">
              <img
                v-if="member.avatarUrl && !brokenAvatars.includes(member.id)"
                class="avatar"
                :src="member.avatarUrl"
                alt=""
                aria-hidden="true"
                @error="markAvatarBroken(member.id)"
              />
              <span v-else class="avatar avatar-initial" aria-hidden="true">{{ initialOf(member) }}</span>
              <span class="name">{{ labelOf(member) }}</span>
              <button
                type="button"
                class="chip-x"
                :aria-label="`移除 ${labelOf(member)}`"
                @mousedown.stop.prevent
                @click="removeParticipant(member)"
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
              :placeholder="participants.length ? '' : '参与人'"
              :aria-label="participants.length ? '再添加参与人' : '参与人'"
              aria-autocomplete="list"
              aria-controls="editor-attendees"
              :aria-expanded="open"
              :aria-activedescendant="open && active >= 0 ? `editor-attendee-${active}` : undefined"
              autocomplete="off"
              spellcheck="false"
              @focus="expand"
              @mousedown.stop
              @keydown="onInputKeydown"
            />
          </div>
          <button
            type="button"
            class="toggle"
            :aria-label="open ? '收起参与人列表' : '展开参与人列表'"
            :aria-expanded="open"
            @mousedown.prevent.stop
            @click="open ? collapse() : expand()"
          >
            <ChevronDown :size="16" class="chevron" :class="{ 'is-open': open }" aria-hidden="true" />
          </button>

          <ul v-if="open" id="editor-attendees" class="list" role="listbox" aria-label="参与人">
            <li
              v-for="(member, index) in options"
              :id="`editor-attendee-${index}`"
              :key="member.id"
              class="option"
              :class="{ 'is-active': index === active }"
              role="option"
              :aria-selected="index === active"
              @mousedown.stop.prevent="pick(member)"
              @mousemove="active = index"
            >
              <img
                v-if="member.avatarUrl && !brokenAvatars.includes(member.id)"
                class="avatar"
                :src="member.avatarUrl"
                alt=""
                aria-hidden="true"
                @error="markAvatarBroken(member.id)"
              />
              <span v-else class="avatar avatar-initial" aria-hidden="true">{{ initialOf(member) }}</span>
              <span class="name">{{ labelOf(member) }}</span>
            </li>
            <li v-if="loading" class="empty" role="presentation" @mousedown.stop.prevent>读取中…</li>
            <li v-else-if="options.length === 0" class="empty" role="presentation" @mousedown.stop.prevent>
              {{ listError || (query.trim() ? '没有匹配的成员' : '没有可邀请的成员') }}
            </li>
          </ul>
        </div>
      </div>

      <div class="row">
        <Clock :size="16" class="icon" aria-hidden="true" />
        <div class="fields">
          <div class="line">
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
        </div>
      </div>

      <div class="row">
        <MapPin :size="16" class="icon" aria-hidden="true" />
        <input v-model="location" type="text" placeholder="添加地点" aria-label="地点" />
      </div>

      <div class="row">
        <AlignLeft :size="16" class="icon" aria-hidden="true" />
        <textarea v-model="description" rows="3" placeholder="添加描述" aria-label="描述" />
      </div>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <div class="footer">
        <span class="spacer" />
        <button type="button" class="ghost" @click="emit('close')">取消</button>
        <button type="submit" class="primary" :disabled="saving">
          {{ saving ? '保存中…' : '保存' }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.scrim {
  position: fixed;
  inset: 0;
  z-index: 10;
  display: grid;
  place-items: center;
  padding: var(--unself-space-4);
  background: var(--unself-color-scrim);
}

.panel {
  position: relative;
  display: flex;
  flex-direction: column;
  inline-size: min(440px, 100%);
  max-block-size: min(88dvh, 680px);
  overflow-y: auto;
  padding: var(--unself-space-6) var(--unself-space-6) var(--unself-space-4);
  background: var(--unself-color-surface);
  border-radius: var(--unself-radius-lg);
  box-shadow: var(--unself-shadow-pop);
}

.close {
  position: absolute;
  inset-block-start: var(--unself-space-3);
  inset-inline-end: var(--unself-space-3);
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

/* 功能标题：居中，间距与既有弹窗同一口径 */
.heading {
  margin: 0 0 var(--unself-space-3);
  text-align: center;
  font-size: var(--unself-font-size-base);
  font-weight: 600;
  color: var(--unself-color-text);
}

.title-input {
  inline-size: 100%;
  margin-block-end: var(--unself-space-4);
  padding: 0 0 var(--unself-space-2);
  font: inherit;
  font-size: var(--unself-font-size-xl);
  font-weight: 600;
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  border-block-end: 1px solid var(--unself-color-border);
  outline: none;
}

.title-input:focus { border-block-end-color: var(--unself-color-primary); }
.title-input::placeholder { color: var(--unself-color-text-tertiary); }

.row {
  display: flex;
  align-items: flex-start;
  gap: var(--unself-space-3);
  margin-block-end: var(--unself-space-3);
}

.icon {
  flex: none;
  margin-block-start: var(--unself-space-2);
  color: var(--unself-color-text-tertiary);
}

.fields { flex: 1; min-inline-size: 0; }

.line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--unself-space-2);
}

.row input[type='text'],
.row textarea {
  font: inherit;
  font-size: var(--unself-font-size-base);
  color: var(--unself-color-text);
  background: var(--unself-color-bg);
  border: 1px solid transparent;
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-1) var(--unself-space-2);
  outline: none;
  transition: border-color var(--unself-duration-fast) var(--unself-ease-out);
}

.row input[type='text'],
.row textarea { inline-size: 100%; box-sizing: border-box; }

.row input:focus,
.row textarea:focus { border-color: var(--unself-color-primary); }

.row textarea { resize: vertical; font-family: inherit; line-height: 1.5; }

.row input::placeholder,
.row textarea::placeholder { color: var(--unself-color-text-tertiary); }

/* 参与人：一行到底不换行——放不下横向滚，卡片高度不随选人变化（同邀请弹窗口径） */
.combo {
  position: relative;
  display: flex;
  flex: 1;
  align-items: center;
  gap: var(--unself-space-2);
  min-inline-size: 0;
  padding: var(--unself-space-1) var(--unself-space-2);
  background: var(--unself-color-bg);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  transition: border-color var(--unself-duration-fast) var(--unself-ease-out);
}

.combo:focus-within { border-color: var(--unself-color-primary); }

.stream {
  display: flex;
  flex: 1;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--unself-space-2);
  min-inline-size: 0;
  overflow-x: auto;
  scrollbar-width: thin;
}

/* 输入框只是这行的尾巴，跟着标签收缩；容器边框画在 .combo 上 */
.row input.combo-input {
  flex: 1 1 8em;
  inline-size: auto;
  min-inline-size: 2em;
  padding: var(--unself-space-1) 0;
  background: transparent;
  border: 0;
  border-radius: 0;
}

.row input.combo-input:focus { border-color: transparent; }

.chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--unself-space-1);
  padding: 2px var(--unself-space-1);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-full);
}

.chip .name {
  max-inline-size: 10em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
}

.chip-x {
  display: grid;
  place-items: center;
  inline-size: 16px;
  block-size: 16px;
  color: var(--unself-color-text-tertiary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.chip-x:hover { color: var(--unself-color-text); background: var(--unself-color-surface-hover); }

.avatar {
  flex: none;
  inline-size: 20px;
  block-size: 20px;
  border-radius: var(--unself-radius-full);
  object-fit: cover;
}

.avatar-initial {
  display: grid;
  place-items: center;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
  background: var(--unself-color-bg);
}

.toggle {
  flex: none;
  display: grid;
  place-items: center;
  inline-size: 24px;
  block-size: 24px;
  color: var(--unself-color-text-tertiary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.toggle:hover { color: var(--unself-color-text); background: var(--unself-color-surface-hover); }

.chevron {
  transition: transform var(--unself-duration-fast) var(--unself-ease-out);
}

.chevron.is-open { transform: rotate(180deg); }

.list {
  position: absolute;
  inset-inline: 0;
  inset-block-start: calc(100% + var(--unself-space-1));
  z-index: 2;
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
  gap: var(--unself-space-3);
  padding: var(--unself-space-2);
  border-radius: var(--unself-radius-md);
  cursor: pointer;
}

.option.is-active { background: var(--unself-color-surface-hover); }

.option .name {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
}

.empty {
  padding: var(--unself-space-2);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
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

.error {
  margin: 0 0 var(--unself-space-2);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-danger);
}

.footer {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  margin-block-start: var(--unself-space-4);
}

.spacer { flex: 1; }

button.ghost,
button.primary {
  font: inherit;
  font-size: var(--unself-font-size-sm);
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-2) var(--unself-space-4);
  cursor: pointer;
  transition: background-color var(--unself-duration-fast) var(--unself-ease-out);
}

button.ghost {
  color: var(--unself-color-text);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
}

button.ghost:hover { background: var(--unself-color-surface-hover); }

button.primary {
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  border: 1px solid var(--unself-color-primary);
}

button.primary:hover { background: var(--unself-color-primary-hover); }
button.primary:disabled { opacity: 0.6; cursor: default; }

/* 手机：贴底铺满宽、只留上方圆角，表单自己滚 */
@media (max-width: 480px) {
  .scrim {
    place-items: end stretch;
    padding: 0;
  }

  .panel {
    inline-size: 100%;
    max-block-size: 92dvh;
    border-start-start-radius: var(--unself-radius-lg);
    border-start-end-radius: var(--unself-radius-lg);
    border-end-start-radius: 0;
    border-end-end-radius: 0;
    padding-block-end: max(var(--unself-space-3), env(safe-area-inset-bottom));
  }
}

@media (prefers-reduced-motion: reduce) {
  .row input, .row textarea, .combo, .chevron, button { transition: none; }
}
</style>
