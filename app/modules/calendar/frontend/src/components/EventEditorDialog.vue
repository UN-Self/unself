<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { AlignLeft, Clock, MapPin, X } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import type { CalendarEvent } from '../../../src/types'
import {
  ApiError,
  AuthExpiredError,
  EventGoneError,
  VersionConflictError,
  createEvent,
  deleteEvent,
  patchEvent,
} from '../lib/api'
import DateRangeField from './DateRangeField.vue'
import TimeField from './TimeField.vue'
import type { Draft } from '../lib/draft'
import { fromZonedInput, toZonedInput } from '../lib/time'

/**
 * 新建 / 编辑日程弹窗（照飞书那套：标题一行、时间一行、地点一行、描述一行，底部取消 + 保存）。
 * 没有多余的说明文字——控件自己在说自己在干什么。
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
  deleted: [id: string]
  conflict: [payload: { latest: CalendarEvent; actorName: string | null; draft: Draft }]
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
const deleting = ref(false)
const error = ref('')

const isEdit = computed(() => props.mode === 'edit')

// iframe 里 autofocus 属性会被浏览器拒（控制台报 blocked），改成挂载后自己聚焦
onMounted(() => {
  titleInput.value?.focus()
})

// 改开始日期时把结束日期一起带走，免得出现「结束早于开始」这种非得回头再修的状态
watch(startDate, (value) => {
  if (endDate.value < value) endDate.value = value
})

function draft(): Draft {
  return {
    title: title.value,
    description: description.value,
    location: location.value,
    startDate: startDate.value,
    startTime: startTime.value,
    endDate: endDate.value,
    endTime: endTime.value,
    allDay: allDay.value,
  }
}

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
      forbidden: '只有创建者可以删除这条日程',
    }
    return (error.code && messages[error.code]) ?? error.message
  }
  return '保存失败，请重试'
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
    const saved = isEdit.value && base
      ? await patchEvent(base.id, { ...payload, baseVersion: base.version })
      : await createEvent(payload)
    emit('saved', saved)
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      emit('authExpired')
      return
    }
    if (err instanceof VersionConflictError) {
      emit('conflict', { latest: err.event, actorName: err.actorName, draft: draft() })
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

async function remove(): Promise<void> {
  if (!base) return
  error.value = ''
  deleting.value = true
  try {
    await deleteEvent(base.id, base.version)
    emit('deleted', base.id)
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      emit('authExpired')
      return
    }
    if (err instanceof VersionConflictError) {
      emit('conflict', { latest: err.event, actorName: err.actorName, draft: draft() })
      return
    }
    error.value = describe(err)
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <div class="scrim" @click.self="emit('close')">
    <form class="panel" @submit.prevent="save">
      <button type="button" class="close" aria-label="关闭" @click="emit('close')">
        <X :size="18" aria-hidden="true" />
      </button>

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
        <button v-if="isEdit" type="button" class="danger-text" :disabled="deleting" @click="remove">
          {{ deleting ? '删除中…' : '删除' }}
        </button>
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
  inline-size: min(440px, 100%);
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
button.primary,
button.danger-text {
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

button.danger-text {
  color: var(--unself-color-danger);
  background: transparent;
  border: 1px solid transparent;
}

button.danger-text:hover { background: var(--unself-color-danger-soft); }

@media (prefers-reduced-motion: reduce) {
  .row input, .row textarea, button { transition: none; }
}
</style>
