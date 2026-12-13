<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { CalendarDays, Check, MapPin, TriangleAlert, UserRound, X } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import {
  ApiError,
  AuthExpiredError,
  EventGoneError,
  getInvite,
  respondInvite,
} from '../lib/api'
import type { InvitePreview, ShareState } from '../lib/api'
import { toZonedInput } from '../lib/time'

/**
 * 分享链接落地页：一张卡片读完日程，待处理时原地表态。
 * 握手没好之前是「正在连接」，不是「请先登录」；链接失效（404）落「链接已失效」、
 * 指向的日程已被改期或删除（400 event_not_current）落「日程已更新或删除」，都带重试。
 */
const props = defineProps<{ token: string; ready: boolean; connecting: boolean }>()
const emit = defineEmits<{ retry: [] }>()

type Status = 'loading' | 'ready' | 'gone' | 'auth' | 'stale' | 'failed'

const status = ref<Status>('loading')
const preview = ref<InvitePreview | null>(null)
const myState = ref<ShareState>(null)
const loadError = ref('')
const answerError = ref('')
const answering = ref<'accepted' | 'declined' | null>(null)

const event = computed(() => preview.value?.event ?? null)

/** 该时区下的日历日（YYYY-MM-DD），全天事件只比日期。 */
function plainDate(ms: number, timeZone: string): string {
  return toZonedInput(ms, timeZone).slice(0, 10)
}

const when = computed(() => {
  const item = event.value
  if (!item) return ''
  if (item.allDay) {
    const first = plainDate(item.startAt, item.timezone)
    const last = plainDate(item.endAt - 1, item.timezone)
    return first === last ? `${first} · 全天` : `${first} 至 ${last} · 全天`
  }
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: item.timezone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatRange(item.startAt, item.endAt)
})

async function load(): Promise<void> {
  loadError.value = ''
  answerError.value = ''
  if (!props.ready) {
    // 握手还在进行（connecting）就别急着说「请先登录」；握手失败过才落 auth
    status.value = props.connecting ? 'loading' : 'auth'
    return
  }
  status.value = 'loading'
  try {
    const data = await getInvite(props.token)
    preview.value = data
    myState.value = data.myState
    status.value = 'ready'
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      status.value = 'auth'
      return
    }
    if (err instanceof EventGoneError) {
      status.value = 'gone'
      return
    }
    loadError.value = err instanceof ApiError ? err.message : '加载分享日程失败'
    status.value = 'failed'
  }
}

async function respond(state: 'accepted' | 'declined'): Promise<void> {
  if (answering.value) return
  answering.value = state
  answerError.value = ''
  try {
    myState.value = await respondInvite(props.token, state)
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      status.value = 'auth'
      return
    }
    if (err instanceof EventGoneError) {
      status.value = 'gone'
      return
    }
    if (err instanceof ApiError && err.status === 400) {
      // 日程被组织者改期或删除（event_not_current）：链接已无意义，落失效态
      status.value = 'stale'
      return
    }
    answerError.value = '回应失败，请重试'
  } finally {
    answering.value = null
  }
}

watch(() => [props.token, props.ready] as const, () => void load(), { immediate: true })
watch(
  () => props.connecting,
  (now, before) => {
    // 握手从进行中变为结束（无论成败）都要重判一次状态：别停在「正在连接」
    if (before && !now) void load()
  },
)
</script>

<template>
  <div class="scrim">
    <section class="panel" :aria-busy="status === 'loading' || answering !== null">
      <template v-if="status === 'ready' && event">
        <h1 class="title">{{ event.title }}</h1>

        <ul class="rows">
          <li class="row">
            <CalendarDays :size="16" class="icon" aria-hidden="true" />
            <span>{{ when }}</span>
          </li>
          <li v-if="event.location" class="row">
            <MapPin :size="16" class="icon" aria-hidden="true" />
            <span>{{ event.location }}</span>
          </li>
          <li class="row">
            <UserRound :size="16" class="icon" aria-hidden="true" />
            <span>{{ preview?.organizerId }}</span>
          </li>
        </ul>

        <p v-if="answerError" class="error" role="alert">{{ answerError }}</p>

        <div class="actions">
          <span v-if="myState === 'accepted'" class="state is-accepted">
            <Check :size="16" aria-hidden="true" />已接受
          </span>
          <span v-else-if="myState === 'declined'" class="state is-declined">
            <X :size="16" aria-hidden="true" />已拒绝
          </span>
          <template v-else>
            <button type="button" class="primary" :disabled="answering !== null" @click="respond('accepted')">
              接受
            </button>
            <button type="button" class="ghost" :disabled="answering !== null" @click="respond('declined')">
              拒绝
            </button>
          </template>
        </div>
      </template>

      <p v-else-if="status === 'loading'" class="msg">正在加载…</p>

      <template v-else-if="status === 'auth'">
        <p class="msg">请先登录</p>
        <button type="button" class="primary" @click="emit('retry')">重试</button>
      </template>

      <p v-else-if="status === 'gone'" class="msg">
        <TriangleAlert :size="16" aria-hidden="true" />链接已失效
      </p>

      <p v-else-if="status === 'stale'" class="msg">
        <TriangleAlert :size="16" aria-hidden="true" />日程已更新或删除
      </p>

      <template v-else>
        <p class="msg">{{ loadError || '加载分享日程失败' }}</p>
        <button type="button" class="primary" @click="emit('retry')">重试</button>
      </template>
    </section>
  </div>
</template>

<style scoped>
.scrim {
  position: fixed;
  inset: 0;
  z-index: 12;
  display: grid;
  place-items: center;
  padding: var(--unself-space-4);
  background: var(--unself-color-scrim);
}

.panel {
  display: flex;
  flex-direction: column;
  inline-size: min(360px, 100%);
  max-block-size: min(80dvh, 520px);
  overflow-y: auto;
  padding: var(--unself-space-6);
  background: var(--unself-color-surface);
  border-radius: var(--unself-radius-lg);
  box-shadow: var(--unself-shadow-pop);
}

.title {
  margin: 0;
  font-size: var(--unself-font-size-lg, 18px);
  font-weight: 600;
  line-height: var(--unself-line-height-tight, 1.25);
  color: var(--unself-color-text);
  overflow-wrap: anywhere;
}

.rows {
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-2);
  margin: var(--unself-space-4) 0 0;
  padding: 0;
  list-style: none;
}

.row {
  display: flex;
  align-items: flex-start;
  gap: var(--unself-space-3);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
  overflow-wrap: anywhere;
}

.icon {
  flex: none;
  margin-block-start: 1px;
  color: var(--unself-color-text-tertiary);
}

.error {
  margin: var(--unself-space-3) 0 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-danger);
}

.actions {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  flex: none;
  margin-block-start: var(--unself-space-6);
}

.state {
  display: inline-flex;
  align-items: center;
  gap: var(--unself-space-1);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
}

.state.is-accepted { color: var(--unself-color-primary); }

.msg {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  margin: 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
}

.msg + button { align-self: flex-start; margin-block-start: var(--unself-space-4); }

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
button.primary:disabled,
button.ghost:disabled { opacity: 0.6; cursor: default; }

/* 手机：贴底铺满宽、只留上方圆角（同邀请弹窗） */
@media (max-width: 480px) {
  .scrim {
    place-items: end stretch;
    padding: 0;
  }

  .panel {
    inline-size: 100%;
    max-block-size: 78dvh;
    border-start-start-radius: var(--unself-radius-lg);
    border-start-end-radius: var(--unself-radius-lg);
    border-end-start-radius: 0;
    border-end-end-radius: 0;
    padding-block-end: max(var(--unself-space-3), env(safe-area-inset-bottom));
  }
}

@media (prefers-reduced-motion: reduce) {
  button { transition: none; }
}
</style>
