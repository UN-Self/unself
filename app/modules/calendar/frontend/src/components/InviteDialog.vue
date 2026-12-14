<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { Check, ChevronDown, UserPlus, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError, AuthExpiredError, inviteEvent } from '../lib/api'
import { listMembers } from '../lib/directory'
import type { DirectoryMember } from '../lib/directory'

/**
 * 邀请成员：多选 combobox。
 * 进弹窗不展开；点输入框或下拉按钮展开，打字动态筛，点选一次加一个标签、
 * 下拉保持开着可连选；点组件外任意区域或再点下拉按钮收起；「确定」统一提交。
 * 名单来自 core 的成员目录（模块面 acl：只回 active、已排除自己），服务端按显示名过滤。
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
const box = ref<HTMLDivElement | null>(null)

/** 已选的人（标签）；「确定」才统一提交，发出成功的转「已发出」，失败的可重试。 */
const picked = ref<DirectoryMember[]>([])
const pickedIds = computed(() => new Set(picked.value.map((member) => member.id)))

/** 每个标签的发出状态：缺省 = 还没发，sent = 已发出，failed = 上次失败可重试。 */
type SendState = 'sent' | 'failed'
const sendStates = ref<Record<string, SendState>>({})

function stateOf(member: DirectoryMember): SendState | undefined {
  return sendStates.value[member.id]
}

function markSent(id: string): void {
  sendStates.value = { ...sendStates.value, [id]: 'sent' }
}

function markFailed(id: string): void {
  sendStates.value = { ...sendStates.value, [id]: 'failed' }
}

/** 还有没发出去的（含输入框里刚打的字）→ 主按钮是「确定」；全发完了 → 「完成」。 */
const doneMode = computed(
  () => picked.value.length > 0 && query.value.trim() === '' && picked.value.every((member) => stateOf(member) === 'sent'),
)

const primaryLabel = computed(() => (doneMode.value ? '完成' : '确定'))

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
    }
  }
}

function schedule(keyword: string): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void load(keyword), DEBOUNCE_MS)
}

/** 展开下拉：拉一次当前关键词的名单。 */
function expand(): void {
  if (timer) clearTimeout(timer)
  open.value = true
  void load(query.value)
}

function collapse(): void {
  if (timer) clearTimeout(timer)
  timer = null
  open.value = false
}

/** 点选：加标签、清输入，下拉保持开着可连选；已选过的不重复进。 */
function pick(member: DirectoryMember): void {
  if (!pickedIds.value.has(member.id)) picked.value = [...picked.value, member]
  query.value = ''
  options.value = options.value.filter((item) => item.id !== member.id)
  active.value = options.value.length ? 0 : -1
  input.value?.focus()
}

function remove(member: DirectoryMember): void {
  picked.value = picked.value.filter((item) => item.id !== member.id)
}

/** 点组件外任意区域收起下拉（选人那下 mousedown 已被 prevent，不会落到这里）。 */
function onDocMousedown(event: MouseEvent): void {
  if (!open.value) return
  if (box.value && event.target instanceof Node && box.value.contains(event.target)) return
  collapse()
}

watch(query, (value) => {
  schedule(value)
})

function onInputKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (open.value) {
      collapse()
      return
    }
    emit('close')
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

onMounted(() => {
  document.addEventListener('mousedown', onDocMousedown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown)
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
  // 全部发出后再点一次：这次才是关窗。
  if (doneMode.value) {
    emit('invited')
    return
  }
  // 输入框里还留着字：先对一次人，对上进标签（下拉不关），对不上报错。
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
  collapse()
  if (picked.value.length === 0) {
    input.value?.focus()
    return
  }
  // 只发还没成功的：上轮失败的重试，已发出的不重复发。
  const targets = picked.value.filter((member) => stateOf(member) !== 'sent')
  if (targets.length === 0) {
    emit('invited')
    return
  }
  busy.value = true
  let failure: unknown = null
  let failed = 0
  try {
    for (const member of targets) {
      try {
        await inviteEvent(props.eventId, member.id)
        markSent(member.id)
      } catch (err) {
        if (err instanceof AuthExpiredError) {
          emit('authExpired')
          return
        }
        markFailed(member.id)
        failed += 1
        failure = err
      }
    }
  } finally {
    busy.value = false
  }
  if (failed > 0) {
    error.value = `${describe(failure)}，点「${primaryLabel.value}」可重试没发出的成员`
  }
}
</script>

<template>
  <div class="scrim" @click.self="emit('close')">
    <form class="panel" role="dialog" aria-labelledby="invite-heading" @submit.prevent="submit">
      <button type="button" class="close" aria-label="关闭" @click="emit('close')">
        <X :size="18" aria-hidden="true" />
      </button>

      <h2 class="heading" id="invite-heading">邀请</h2>

      <div ref="box" class="box">
        <div class="row">
          <UserPlus :size="16" class="icon" aria-hidden="true" />
          <span
            v-for="member in picked"
            :key="member.id"
            class="chip"
            :class="{ 'is-sent': stateOf(member) === 'sent', 'is-failed': stateOf(member) === 'failed' }"
            :title="stateOf(member) === 'sent' ? '已发出' : undefined"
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
            <Check
              v-if="stateOf(member) === 'sent'"
              :size="12"
              class="chip-check"
              aria-label="已发出"
            />
            <button
              v-else
              type="button"
              class="chip-x"
              :aria-label="`移除 ${labelOf(member)}`"
              @mousedown.stop.prevent
              @click="remove(member)"
            >
              <X :size="12" aria-hidden="true" />
            </button>
          </span>
          <input
            ref="input"
            v-model="query"
            type="text"
            role="combobox"
            :placeholder="picked.length ? '' : '输入名字或账号'"
            :aria-label="picked.length ? '继续添加成员' : '邀请谁'"
            aria-autocomplete="list"
            aria-controls="invite-members"
            :aria-expanded="open"
            :aria-activedescendant="open && active >= 0 ? `invite-option-${active}` : undefined"
            autocomplete="off"
            spellcheck="false"
            @focus="expand"
            @mousedown.stop
            @keydown="onInputKeydown"
          />
          <button
            type="button"
            class="toggle"
            :aria-label="open ? '收起成员列表' : '展开成员列表'"
            :aria-expanded="open"
            @mousedown.prevent.stop
            @click="open ? collapse() : expand()"
          >
            <ChevronDown :size="16" class="chevron" :class="{ 'is-open': open }" aria-hidden="true" />
          </button>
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
            @mousedown.stop.prevent="pick(member)"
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
          <li v-if="loading" class="empty" role="presentation" @mousedown.stop.prevent>读取中…</li>
          <li v-else-if="options.length === 0" class="empty" role="presentation" @mousedown.stop.prevent>
            {{ listError || (query.trim() ? '没有匹配的成员' : '没有可邀请的成员') }}
          </li>
        </ul>
      </div>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <div class="footer">
        <span class="spacer" />
        <button type="button" class="ghost" @click="emit('close')">取消</button>
        <button type="submit" class="primary" :disabled="busy || picked.length === 0">
          {{ primaryLabel }}
        </button>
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

/* 功能标题：居中、与其他弹窗同一套间距与字阶 */
.heading {
  flex: none;
  margin: 0 0 var(--unself-space-4);
  text-align: center;
  font-size: var(--unself-font-size-base);
  font-weight: 600;
  color: var(--unself-color-text);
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

/* 组合框：标签与输入框同框，右端下拉按钮；全宽，水平方向由 panel 内边距对齐 */
.box {
  position: relative;
  flex: none;
}

/* 标签区单行向右延伸：放不下出水平滚动条，容器定高，卡片布局不随选择变化 */
.row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--unself-space-2);
  padding: var(--unself-space-1) var(--unself-space-2);
  background: var(--unself-color-bg);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  transition: border-color var(--unself-duration-fast) var(--unself-ease-out);
  overflow-x: auto;
  scrollbar-width: thin;
}

.row:focus-within { border-color: var(--unself-color-primary); }

.icon { flex: none; color: var(--unself-color-text-tertiary); }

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

/* 已发出：置灰打勾、不再可改；失败：红边留着，可重试 */
.chip.is-sent {
  border-color: transparent;
  background: var(--unself-color-bg);
  cursor: default;
}

.chip.is-sent .name { color: var(--unself-color-text-tertiary); }

.chip.is-sent .avatar { filter: grayscale(1); opacity: 0.55; }

.chip-check { flex: none; color: var(--unself-color-success); }

.chip.is-failed { border-color: var(--unself-color-danger); }

.chip.is-failed .name { color: var(--unself-color-danger); }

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

.row input {
  flex: 1 1 2em;
  min-inline-size: 2em;
  font: inherit;
  font-size: var(--unself-font-size-base);
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  padding: var(--unself-space-1) 0;
  outline: none;
}

/* 没有标签时输入框是唯一伸缩项，保底宽度让 placeholder 完整可读 */
.row input:only-of-type { flex-basis: 8em; }

.row input::placeholder { color: var(--unself-color-text-tertiary); }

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
  z-index: 1;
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

/* 手机：贴底铺满宽、只留上方圆角 */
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
  .row, .chevron, button { transition: none; }
}
</style>
