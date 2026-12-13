<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { UserPlus, X } from 'lucide-vue-next'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError, AuthExpiredError, inviteEvent } from '../lib/api'
import { listMembers } from '../lib/directory'
import type { DirectoryMember } from '../lib/directory'

/**
 * 邀请一个人：一个输入框 + 下拉名单。
 * 名单来自 core 的成员目录（模块面 acl：只回 active、已排除自己），服务端按显示名过滤；
 * 提交前把手打的字在已拉到的名单里精确对一次：对上就是那个人，对不上不发请求。
 */
const props = defineProps<{ eventId: string }>()
const emit = defineEmits<{ close: []; invited: []; authExpired: [] }>()

const query = ref('')
const selected = ref<DirectoryMember | null>(null)
const options = ref<DirectoryMember[]>([])
const open = ref(false)
const active = ref(-1)
const loading = ref(false)
const listError = ref('')
const error = ref('')
const busy = ref(false)
const input = ref<HTMLInputElement | null>(null)

const DEBOUNCE_MS = 250
let timer: ReturnType<typeof setTimeout> | null = null
let reqId = 0

function labelOf(member: DirectoryMember): string {
  return member.displayName?.trim() || member.id
}

function initialOf(member: DirectoryMember): string {
  return labelOf(member).slice(0, 1).toUpperCase()
}

async function load(keyword: string): Promise<void> {
  const my = ++reqId
  loading.value = true
  try {
    const list = await listMembers(keyword)
    if (my !== reqId) return
    options.value = list
    listError.value = ''
    active.value = list.length ? 0 : -1
  } catch (err) {
    if (my !== reqId) return
    options.value = []
    listError.value = err instanceof Error ? err.message : '读取成员名单失败'
    active.value = -1
  } finally {
    if (my === reqId) {
      loading.value = false
      open.value = true
    }
  }
}

function schedule(keyword: string): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void load(keyword), DEBOUNCE_MS)
}

function pick(member: DirectoryMember): void {
  // 选中即收摊：排下的 debounce 再跑会把下拉用旧关键词弹回来
  if (timer) clearTimeout(timer)
  timer = null
  selected.value = member
  query.value = labelOf(member)
  options.value = []
  open.value = false
  active.value = -1
}

function onFocus(): void {
  if (timer) clearTimeout(timer)
  void load(selected.value ? '' : query.value)
}

watch(query, (value) => {
  // 由 pick 写回来的那次不算改动
  if (selected.value && value === labelOf(selected.value)) return
  selected.value = null
  schedule(value)
})

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    if (open.value) {
      open.value = false
      return
    }
    emit('close')
    return
  }
  if (!open.value || options.value.length === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    active.value = (active.value + 1) % options.value.length
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    active.value = (active.value - 1 + options.value.length) % options.value.length
    return
  }
  if (event.key === 'Enter' && active.value >= 0) {
    event.preventDefault()
    const member = options.value[active.value]
    if (member) pick(member)
  }
}

onMounted(() => {
  input.value?.focus()
  void load('')
})

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})

function describe(err: unknown): string {
  if (err instanceof ApiError && err.code) {
    const messages: Record<string, string> = {
      user_not_found: '找不到这个用户',
      cannot_invite_self: '不能邀请自己',
      userId_required: '要选一个人',
    }
    const text = messages[err.code]
    if (text) return text
  }
  return '邀请失败，请重试'
}

async function submit(): Promise<void> {
  error.value = ''
  // 没点选时先拿输入框里的字在目录里精确对一次：对上就是那个人，对不上不发请求。
  // 目录只回 active 成员，停用的、不存在的一律走「找不到这个用户」。
  if (!selected.value) {
    const typed = query.value.trim()
    if (!typed) {
      input.value?.focus()
      return
    }
    if (listError.value) {
      // 名单本身没拉到（接口挂了/没权限）：这是故障，不是「这个人不存在」
      error.value = listError.value
      return
    }
    const typedLower = typed.toLowerCase()
    const match = options.value.find(
      (member) => member.id.toLowerCase() === typedLower || labelOf(member).toLowerCase() === typedLower,
    )
    if (!match) {
      error.value = '找不到这个用户'
      return
    }
    selected.value = match
  }
  busy.value = true
  try {
    await inviteEvent(props.eventId, selected.value.id)
    emit('invited')
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      emit('authExpired')
      return
    }
    error.value = describe(err)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="scrim" @click.self="emit('close')">
    <form class="panel" @submit.prevent="submit">
      <button type="button" class="close" aria-label="关闭" @click="emit('close')">
        <X :size="18" aria-hidden="true" />
      </button>

      <div class="row">
        <UserPlus :size="16" class="icon" aria-hidden="true" />
        <input
          ref="input"
          v-model="query"
          type="text"
          role="combobox"
          placeholder="输入名字或账号"
          aria-label="邀请谁"
          aria-autocomplete="list"
          aria-controls="invite-members"
          :aria-expanded="open"
          :aria-activedescendant="open && active >= 0 ? `invite-option-${active}` : undefined"
          autocomplete="off"
          spellcheck="false"
          @focus="onFocus"
          @keydown="onKeydown"
        />
      </div>

      <ul v-if="open" id="invite-members" class="list" role="listbox" aria-label="成员">
        <li
          v-for="(member, index) in options"
          :id="`invite-option-${index}`"
          :key="member.id"
          class="option"
          :class="{ 'is-active': index === active }"
          role="option"
          :aria-selected="index === active"
          @mousedown.prevent="pick(member)"
          @mousemove="active = index"
        >
          <img
            v-if="member.avatarUrl"
            class="avatar"
            :src="member.avatarUrl"
            alt=""
            aria-hidden="true"
          />
          <span v-else class="avatar avatar-initial" aria-hidden="true">{{ initialOf(member) }}</span>
          <span class="name">{{ labelOf(member) }}</span>
        </li>
        <li v-if="loading" class="empty" role="presentation">读取中…</li>
        <li v-else-if="options.length === 0" class="empty" role="presentation">
          {{ listError || (query.trim() ? '没有匹配的成员' : '没有可邀请的成员') }}
        </li>
      </ul>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <div class="footer">
        <span class="spacer" />
        <button type="button" class="ghost" @click="emit('close')">取消</button>
        <button type="submit" class="primary" :disabled="busy">邀请</button>
      </div>
    </form>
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
  position: relative;
  display: flex;
  flex-direction: column;
  inline-size: min(360px, 100%);
  max-block-size: min(80dvh, 520px);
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

.row {
  display: flex;
  align-items: center;
  gap: var(--unself-space-3);
  flex: none;
}

.icon { flex: none; color: var(--unself-color-text-tertiary); }

.row input {
  flex: 1;
  min-inline-size: 0;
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

.row input:focus { border-color: var(--unself-color-primary); }
.row input::placeholder { color: var(--unself-color-text-tertiary); }

.list {
  flex: 1 1 auto;
  min-block-size: 0;
  overflow-y: auto;
  margin: var(--unself-space-2) 0 0;
  padding: 0;
  list-style: none;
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

.avatar {
  flex: none;
  inline-size: 24px;
  block-size: 24px;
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

.name {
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

.error {
  margin: var(--unself-space-2) 0 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-danger);
}

.footer {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  flex: none;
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

/* 手机：贴底铺满宽、只留上方圆角，名单区独占剩余高度 */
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
  .row input, button { transition: none; }
}
</style>
