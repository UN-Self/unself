<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { UserPlus, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError, AuthExpiredError, inviteEvent } from '../lib/api'
import { listMembers } from '../lib/directory'
import type { DirectoryMember } from '../lib/directory'

/**
 * 邀请成员：输入 + 下拉多选，点「确定」一次发出全部邀请。
 * 名单来自 core 的成员目录（模块面 acl：只回 active、已排除自己），服务端按显示名过滤；
 * 手打的字先在名单里精确对一次，对上才能进已选，对不上不发请求。
 */
const props = defineProps<{ eventId: string }>()
const emit = defineEmits<{ close: []; invited: []; authExpired: [] }>()

const query = ref('')
const options = ref<DirectoryMember[]>([])
const open = ref(false)
const active = ref(-1)
const loading = ref(false)
const listError = ref('')
const error = ref('')
const busy = ref(false)
const input = ref<HTMLInputElement | null>(null)

/** 已勾选的人；点选不关弹窗，逐个可移除，「确定」才统一提交。 */
const picked = ref<DirectoryMember[]>([])
const pickedIds = computed(() => new Set(picked.value.map((member) => member.id)))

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
    options.value = list.filter((member) => !pickedIds.value.has(member.id))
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
  // 选人不关弹窗；已选过的不重复进（下拉里本来就过滤掉了，这里兜一层）
  if (timer) clearTimeout(timer)
  timer = null
  if (!pickedIds.value.has(member.id)) picked.value = [...picked.value, member]
  query.value = ''
  options.value = []
  open.value = false
  active.value = -1
  input.value?.focus()
}

function remove(member: DirectoryMember): void {
  picked.value = picked.value.filter((item) => item.id !== member.id)
}

function onFocus(): void {
  if (timer) clearTimeout(timer)
  void load(query.value)
}

watch(query, (value) => {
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
  // 输入框里还留着字：先对一次人，对上进已选（不关弹窗），对不上报错。
  const typed = query.value.trim()
  if (typed) {
    if (listError.value) {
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
    if (!pickedIds.value.has(match.id)) picked.value = [...picked.value, match]
    query.value = ''
  }
  if (picked.value.length === 0) {
    input.value?.focus()
    return
  }
  busy.value = true
  try {
    for (const member of picked.value) {
      await inviteEvent(props.eventId, member.id)
    }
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

      <p v-if="picked.length" class="picked-label" aria-hidden="true">已选</p>
      <ul v-if="picked.length" class="picked" aria-label="已选成员">
        <li v-for="member in picked" :key="member.id" class="chip">
          <img
            v-if="member.avatarUrl"
            class="avatar"
            :src="member.avatarUrl"
            alt=""
            aria-hidden="true"
          />
          <span v-else class="avatar avatar-initial" aria-hidden="true">{{ initialOf(member) }}</span>
          <span class="name">{{ labelOf(member) }}</span>
          <button type="button" class="chip-x" :aria-label="`移除 ${labelOf(member)}`" @click="remove(member)">
            <X :size="12" aria-hidden="true" />
          </button>
        </li>
      </ul>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <div class="footer">
        <span class="spacer" />
        <button type="button" class="ghost" @click="emit('close')">取消</button>
        <button type="submit" class="primary" :disabled="busy || picked.length === 0">确定</button>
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

/* 关闭按钮占右上角：标题行右侧给它让位，不与输入框重叠 */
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
  /* 右端留出关闭按钮的宽度，不再重叠 */
  padding-inline-end: 32px;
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

.picked-label {
  flex: none;
  margin: var(--unself-space-3) 0 0;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
}

.picked {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  gap: var(--unself-space-2);
  margin: var(--unself-space-2) 0 0;
  padding: 0;
  list-style: none;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: var(--unself-space-2);
  padding: var(--unself-space-1) var(--unself-space-2);
  background: var(--unself-color-bg);
  border-radius: var(--unself-radius-full);
}

.chip .name {
  max-inline-size: 12em;
}

.chip-x {
  display: grid;
  place-items: center;
  inline-size: 18px;
  block-size: 18px;
  color: var(--unself-color-text-tertiary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.chip-x:hover { color: var(--unself-color-text); background: var(--unself-color-surface-hover); }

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
