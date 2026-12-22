<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

import { Trash2, UserPlus, X } from 'lucide-vue-next'

import UButton from '@unself/ui/button'

import { DocsApiError } from '../lib/docs-api'
import type { DocMember, ShareApi, ShareUser } from '../lib/docs-share-api'
import { errorText, type AccessLevel, type DocRole, type MemberRole } from '../lib/docs-types'

/**
 * 共享面板：文档级 access 三档 + 成员列表（改角色/移除）+ 目录搜索加人。
 *
 * 契约真值：issue #448 D17——仅 owner 可见与可操作。权限裁决在服务端，
 * 这里只在 owner 时渲染；接口失败显式展示人话，access 失败回滚到切换前取值。
 */
const props = defineProps<{
  docId: string
  api: ShareApi
  /** 当前用户 id：搜索结果里排除自己。 */
  meId: string
  /** 当前用户在这份文档里的角色；非 owner 整个面板不渲染。 */
  role: DocRole
  /** 文档当前 access 档位（缺失时由调用方兜底 private）。 */
  access: AccessLevel
}>()

const emit = defineEmits<{
  'update:access': [access: AccessLevel]
  close: []
}>()

const ACCESS_OPTIONS: { value: AccessLevel; label: string; hint: string }[] = [
  { value: 'private', label: '私有', hint: '仅所有者与已添加成员可访问' },
  { value: 'read_all', label: '所有人可读', hint: '所有登录用户都能查看' },
  { value: 'edit_all', label: '所有人可编辑', hint: '所有登录用户都能编辑' },
]

const isOwner = computed(() => props.role === 'owner')

const currentAccess = ref<AccessLevel>(props.access)
const accessBusy = ref(false)

const members = ref<DocMember[]>([])
const membersLoading = ref(false)
const memberBusy = ref<string | null>(null)
const names = ref<Record<string, string>>({})

const query = ref('')
const results = ref<ShareUser[]>([])
const searching = ref(false)
const searched = ref(false)
const addRole = ref<MemberRole>('viewer')
const addingId = ref<string | null>(null)

const error = ref('')

watch(
  () => props.access,
  (next) => {
    currentAccess.value = next
  },
)

function shareErrorText(cause: unknown, fallback: string): string {
  if (cause instanceof DocsApiError) {
    if (cause.code === 'forbidden') return '只有文档所有者可以管理共享。'
    if (cause.code === 'not_found') return '文档不存在或已被删除。'
    if (cause.code === 'invalid_request') return '操作不合法：不能添加自己，角色只能是可编辑或只读。'
    return errorText(cause.code)
  }
  return fallback
}

function memberName(member: DocMember): string {
  const display = member.displayName ?? names.value[member.userId]
  return display !== undefined && display !== '' ? display : member.userId
}

async function loadMembers(id: string): Promise<void> {
  membersLoading.value = true
  error.value = ''
  try {
    members.value = await props.api.listMembers(id)
    const nextNames: Record<string, string> = { ...names.value }
    for (const member of members.value) {
      if (typeof member.displayName === 'string' && member.displayName !== '') {
        nextNames[member.userId] = member.displayName
      }
    }
    names.value = nextNames
  } catch (cause) {
    error.value = shareErrorText(cause, '成员加载失败，请稍后重试。')
  } finally {
    membersLoading.value = false
  }
}

onMounted(() => {
  if (isOwner.value) void loadMembers(props.docId)
})

watch(
  () => props.docId,
  (next) => {
    if (!isOwner.value) return
    members.value = []
    results.value = []
    query.value = ''
    void loadMembers(next)
  },
)

async function chooseAccess(next: AccessLevel): Promise<void> {
  if (!isOwner.value || accessBusy.value || next === currentAccess.value) return
  const previous = currentAccess.value
  currentAccess.value = next
  accessBusy.value = true
  error.value = ''
  try {
    const applied = await props.api.setAccess(props.docId, next)
    currentAccess.value = applied
    emit('update:access', applied)
  } catch (cause) {
    currentAccess.value = previous
    error.value = shareErrorText(cause, '权限设置失败，请稍后重试。')
  } finally {
    accessBusy.value = false
  }
}

async function changeRole(member: DocMember, event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement
  const next = select.value as MemberRole
  if (next === member.role || memberBusy.value !== null) return
  memberBusy.value = member.userId
  error.value = ''
  try {
    const updated = await props.api.setMember(props.docId, member.userId, next)
    members.value = members.value.map((item) =>
      item.userId === member.userId
        ? { ...item, ...updated, role: updated.role, displayName: updated.displayName ?? item.displayName }
        : item,
    )
  } catch (cause) {
    select.value = member.role
    error.value = shareErrorText(cause, '成员角色修改失败，请稍后重试。')
  } finally {
    memberBusy.value = null
  }
}

async function removeMember(member: DocMember): Promise<void> {
  if (memberBusy.value !== null) return
  memberBusy.value = member.userId
  error.value = ''
  try {
    await props.api.removeMember(props.docId, member.userId)
    members.value = members.value.filter((item) => item.userId !== member.userId)
  } catch (cause) {
    error.value = shareErrorText(cause, '移除成员失败，请稍后重试。')
  } finally {
    memberBusy.value = null
  }
}

let searchSeq = 0

async function runSearch(q: string): Promise<void> {
  const text = q.trim()
  const seq = ++searchSeq
  if (text === '') {
    results.value = []
    searching.value = false
    searched.value = false
    return
  }
  searching.value = true
  error.value = ''
  try {
    const users = await props.api.searchUsers(text, 20)
    if (seq !== searchSeq) return
    results.value = users
    searched.value = true
  } catch (cause) {
    if (seq !== searchSeq) return
    results.value = []
    searched.value = true
    error.value = shareErrorText(cause, '搜索用户失败，请稍后重试。')
  } finally {
    if (seq === searchSeq) searching.value = false
  }
}

watch(query, (q) => void runSearch(q))

const memberIds = computed(() => new Set(members.value.map((item) => item.userId)))
const availableUsers = computed(() =>
  results.value.filter((user) => user.userId !== props.meId && !memberIds.value.has(user.userId)),
)

async function addUser(user: ShareUser): Promise<void> {
  if (addingId.value !== null) return
  addingId.value = user.userId
  error.value = ''
  try {
    const created = await props.api.setMember(props.docId, user.userId, addRole.value)
    const displayName = created.displayName ?? user.displayName
    if (displayName !== null && displayName !== undefined && displayName !== '') {
      names.value = { ...names.value, [user.userId]: displayName }
    }
    const nextMember: DocMember = { ...created, userId: created.userId || user.userId, displayName }
    members.value = [
      ...members.value.filter((item) => item.userId !== nextMember.userId),
      nextMember,
    ]
  } catch (cause) {
    error.value = shareErrorText(cause, '添加成员失败，请稍后重试。')
  } finally {
    addingId.value = null
  }
}
</script>

<template>
  <aside v-if="isOwner" class="share" data-test="share-panel">
    <header>
      <UserPlus :size="16" aria-hidden="true" />
      <h3>共享</h3>
      <button
        type="button"
        class="close"
        aria-label="关闭共享"
        data-test="share-close"
        @click="emit('close')"
      >
        <X :size="16" aria-hidden="true" />
      </button>
    </header>

    <p v-if="error" class="error" role="alert" data-test="share-error">{{ error }}</p>

    <div class="content">
      <section class="section">
        <h4>访问权限</h4>
        <div class="access-options" role="group" aria-label="访问权限">
          <button
            v-for="option in ACCESS_OPTIONS"
            :key="option.value"
            type="button"
            class="access-option"
            :class="{ active: currentAccess === option.value }"
            :aria-pressed="currentAccess === option.value"
            :disabled="accessBusy"
            :data-test="`access-${option.value}`"
            @click="chooseAccess(option.value)"
          >
            <span class="access-label">{{ option.label }}</span>
            <span class="access-hint">{{ option.hint }}</span>
          </button>
        </div>
      </section>

      <section class="section">
        <h4>成员</h4>
        <p v-if="membersLoading" class="empty" data-test="members-loading">正在加载成员…</p>
        <p v-else-if="members.length === 0" class="empty" data-test="members-empty">还没有成员。</p>
        <ul v-else class="rows">
          <li
            v-for="member in members"
            :key="member.userId"
            class="row"
            :data-test="`member-row-${member.userId}`"
          >
            <span class="name">{{ memberName(member) }}</span>
            <select
              class="role"
              :value="member.role"
              :aria-label="`${memberName(member)} 的角色`"
              :disabled="memberBusy === member.userId"
              :data-test="`member-role-${member.userId}`"
              @change="changeRole(member, $event)"
            >
              <option value="editor">可编辑</option>
              <option value="viewer">只读</option>
            </select>
            <button
              type="button"
              class="icon-btn danger"
              :disabled="memberBusy === member.userId"
              :aria-label="`移除成员 ${memberName(member)}`"
              :data-test="`member-remove-${member.userId}`"
              @click="removeMember(member)"
            >
              <Trash2 :size="14" aria-hidden="true" />
            </button>
          </li>
        </ul>
      </section>

      <section class="section">
        <h4>添加成员</h4>
        <div class="search-row">
          <input
            v-model="query"
            type="search"
            placeholder="按名字搜索用户"
            aria-label="搜索用户"
            data-test="share-search"
          />
          <select v-model="addRole" class="role" aria-label="新成员角色" data-test="share-add-role">
            <option value="viewer">只读</option>
            <option value="editor">可编辑</option>
          </select>
        </div>
        <p v-if="searching" class="empty" data-test="search-loading">搜索中…</p>
        <p
          v-else-if="searched && availableUsers.length === 0"
          class="empty"
          data-test="search-empty"
        >
          没有可添加的用户。
        </p>
        <ul v-else-if="availableUsers.length > 0" class="rows">
          <li
            v-for="user in availableUsers"
            :key="user.userId"
            class="row"
            :data-test="`search-row-${user.userId}`"
          >
            <span class="name">{{ user.displayName ?? user.userId }}</span>
            <UButton
              variant="outline"
              size="sm"
              :disabled="addingId === user.userId"
              :data-test="`share-add-${user.userId}`"
              @click="addUser(user)"
            >
              添加
            </UButton>
          </li>
        </ul>
      </section>
    </div>
  </aside>
</template>

<style scoped>
.share {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-lg);
  overflow: hidden;
}

header {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  padding: var(--unself-space-3) var(--unself-space-4);
  border-bottom: 1px solid var(--unself-color-border);
  background: var(--unself-color-bg);
  color: var(--unself-color-text-secondary);
}
h3 {
  margin: 0;
  font-size: var(--unself-font-size-sm);
  font-weight: 600;
  color: var(--unself-color-text);
}
.close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-left: auto;
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: none;
  border-radius: var(--unself-radius-sm);
  background: transparent;
  color: var(--unself-color-text-tertiary);
  cursor: pointer;
}
.close:hover {
  background: var(--unself-color-surface-active);
  color: var(--unself-color-text);
}

.error {
  margin: 0;
  padding: var(--unself-space-2) var(--unself-space-4);
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-danger);
  background: var(--unself-color-danger-soft);
}

.content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--unself-space-3) var(--unself-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-4);
}

.section {
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-2);
}
h4 {
  margin: 0;
  font-size: var(--unself-font-size-xs);
  font-weight: 600;
  color: var(--unself-color-text-tertiary);
  letter-spacing: 0.02em;
}

.access-options {
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-2);
}
.access-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: var(--unself-space-2) var(--unself-space-3);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-surface);
  color: var(--unself-color-text);
  text-align: left;
  cursor: pointer;
  transition:
    background var(--unself-duration-fast) var(--unself-ease-out),
    border-color var(--unself-duration-fast) var(--unself-ease-out);
}
.access-option:hover:not(:disabled) {
  background: var(--unself-color-surface-active);
}
.access-option.active {
  border-color: var(--unself-color-primary);
  background: var(--unself-color-primary-soft);
}
.access-option:disabled {
  opacity: 0.7;
  cursor: default;
}
.access-option:focus-visible {
  outline: none;
  box-shadow: var(--unself-focus-ring);
}
.access-label {
  font-size: var(--unself-font-size-sm);
  font-weight: 500;
}
.access-hint {
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
}

.rows {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-2);
}
.row {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  min-width: 0;
}
.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
}

.role {
  font: inherit;
  font-size: var(--unself-font-size-xs);
  padding: var(--unself-space-1) var(--unself-space-2);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-sm);
  background: var(--unself-color-surface);
  color: var(--unself-color-text);
}
.role:focus-visible {
  outline: none;
  box-shadow: var(--unself-focus-ring);
}

.search-row {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
}
input[type='search'] {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: var(--unself-font-size-sm);
  padding: var(--unself-space-1) var(--unself-space-2);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-surface);
  color: var(--unself-color-text);
}
input[type='search']:focus-visible {
  outline: none;
  box-shadow: var(--unself-focus-ring);
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: none;
  border-radius: var(--unself-radius-sm);
  background: transparent;
  color: var(--unself-color-text-tertiary);
  cursor: pointer;
}
.icon-btn.danger:hover:not(:disabled) {
  color: var(--unself-color-danger);
  background: var(--unself-color-danger-soft);
}
.icon-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.icon-btn:focus-visible {
  outline: none;
  box-shadow: var(--unself-focus-ring);
}

.empty {
  margin: 0;
  color: var(--unself-color-text-tertiary);
  font-size: var(--unself-font-size-sm);
}
</style>
