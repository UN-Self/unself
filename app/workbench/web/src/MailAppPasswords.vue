<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, Copy, KeyRound, Trash2 } from 'lucide-vue-next'
import { UButton, UInput } from '@unself/ui'
import ConfirmDialog from './components/ConfirmDialog.vue'
import { createAppPassword, deleteAppPassword, listAppPasswords, type AppPassword } from './lib/session-api'
import type { ApiError } from './lib/api-client'

type LoadState = 'loading' | 'ready' | 'no-mailbox' | 'mail-off' | 'error'

const state = ref<LoadState>('loading')
const items = ref<AppPassword[]>([])
const loadError = ref('')
const actionError = ref('')
const description = ref('')
const nameError = ref('')
const busy = ref(false)
const deletingId = ref<string | null>(null)
const created = ref<{ id: string; description: string; secret: string } | null>(null)
const copied = ref(false)
const copyFallback = ref(false)
const secretEl = ref<HTMLElement | null>(null)
const deleteOpen = ref(false)
const deleteTarget = ref<AppPassword | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | undefined

const deleteMessage = computed(() =>
  deleteTarget.value
    ? `删除后，正在用「${deleteTarget.value.description}」登录的客户端会立即无法收发邮件。`
    : '',
)

const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })

function formatCreatedAt(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : dateFormatter.format(date)
}

function onDescriptionInput(value: string): void {
  description.value = value.slice(0, 60)
  if (nameError.value) nameError.value = ''
}

async function load(): Promise<void> {
  state.value = 'loading'
  loadError.value = ''
  try {
    items.value = await listAppPasswords()
    state.value = 'ready'
  } catch (cause) {
    const err = cause as ApiError
    if (err.status === 404) {
      state.value = 'no-mailbox'
    } else if (err.status === 503) {
      state.value = 'mail-off'
    } else {
      loadError.value = (cause as Error).message
      state.value = 'error'
    }
  }
}

async function submitCreate(): Promise<void> {
  if (busy.value || created.value) return
  actionError.value = ''
  const trimmed = description.value.trim()
  if (!trimmed) {
    nameError.value = '请输入名称'
    return
  }
  if (trimmed.length > 60) {
    nameError.value = '名称不能超过 60 个字符'
    return
  }
  nameError.value = ''
  busy.value = true
  try {
    const result = await createAppPassword(trimmed)
    created.value = { id: result.id, description: result.description, secret: result.secret }
    description.value = ''
    copied.value = false
    copyFallback.value = false
  } catch (cause) {
    actionError.value = (cause as Error).message
  } finally {
    busy.value = false
  }
}

async function copySecret(): Promise<void> {
  const secret = created.value?.secret
  if (!secret) return
  try {
    await navigator.clipboard.writeText(secret)
    copied.value = true
    copyFallback.value = false
    if (copyTimer !== undefined) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copied.value = false
    }, 2000)
  } catch {
    copied.value = false
    copyFallback.value = true
    await nextTick()
    const node = secretEl.value
    if (node) document.getSelection()?.selectAllChildren(node)
  }
}

async function acknowledgeSecret(): Promise<void> {
  created.value = null
  copied.value = false
  copyFallback.value = false
  if (copyTimer !== undefined) {
    clearTimeout(copyTimer)
    copyTimer = undefined
  }
  await load()
}

function askDelete(item: AppPassword): void {
  if (deletingId.value !== null) return
  deleteTarget.value = item
  deleteOpen.value = true
}

async function confirmDelete(): Promise<void> {
  const target = deleteTarget.value
  deleteTarget.value = null
  if (!target) return
  actionError.value = ''
  deletingId.value = target.id
  try {
    await deleteAppPassword(target.id)
    await load()
  } catch (cause) {
    actionError.value = (cause as Error).message
  } finally {
    deletingId.value = null
  }
}

watch(description, () => {
  if (nameError.value) nameError.value = ''
})

onMounted(load)
onBeforeUnmount(() => {
  if (copyTimer !== undefined) clearTimeout(copyTimer)
})
</script>
<template>
  <div class="mail-passwords">
    <div v-if="state === 'loading'" class="mail-passwords-loading" role="status">正在加载应用密码…</div>
    <p v-else-if="state === 'no-mailbox'" class="mail-passwords-note">你还没有工作邮箱，开通后就能在这里管理应用密码。</p>
    <p v-else-if="state === 'mail-off'" class="mail-passwords-note">邮件服务未开启</p>
    <div v-else-if="state === 'error'" class="mail-passwords-error-box">
      <p role="alert" class="mail-passwords-error">{{ loadError }}</p>
      <UButton variant="outline" size="sm" @click="load">重试</UButton>
    </div>
    <template v-else>
      <section v-if="created" class="mail-passwords-created" aria-labelledby="app-password-created-title">
        <div class="mail-passwords-created-title">
          <KeyRound :size="18" aria-hidden="true" />
          <h3 id="app-password-created-title">应用密码已创建</h3>
        </div>
        <p class="mail-passwords-created-text">这是唯一一次显示，请现在复制保存。关闭后无法再查看。</p>
        <code ref="secretEl" class="mail-passwords-secret">{{ created.secret }}</code>
        <div class="mail-passwords-created-actions">
          <UButton variant="outline" size="sm" @click="copySecret">
            <Check v-if="copied" :size="16" aria-hidden="true" />
            <Copy v-else :size="16" aria-hidden="true" />
            {{ copied ? '已复制' : '复制' }}
          </UButton>
          <UButton size="sm" @click="acknowledgeSecret">我已保存</UButton>
        </div>
        <p v-if="copyFallback" role="alert" class="mail-passwords-error">复制失败，请手动选中上面的密码复制。</p>
      </section>

      <p v-if="actionError" role="alert" class="mail-passwords-error">{{ actionError }}</p>

      <ul v-if="items.length" class="mail-passwords-list">
        <li v-for="item in items" :key="item.id" class="mail-passwords-item">
          <div class="mail-passwords-item-main">
            <span class="mail-passwords-item-description">{{ item.description }}</span>
            <span v-if="item.createdAt" class="mail-passwords-item-date">创建于 {{ formatCreatedAt(item.createdAt) }}</span>
          </div>
          <UButton
            class="mail-passwords-delete"
            variant="ghost"
            size="sm"
            :disabled="deletingId !== null"
            @click="askDelete(item)"
          >
            <Trash2 :size="16" aria-hidden="true" />删除
          </UButton>
        </li>
      </ul>
      <p v-else class="mail-passwords-empty">还没有应用密码。添加一个，就能在邮件客户端里用它登录。</p>

      <form class="mail-passwords-form" @submit.prevent="submitCreate">
        <UInput
          :model-value="description"
          label="名称"
          placeholder="Thunderbird"
          name="app-password-description"
          :error="nameError"
          :disabled="busy || created !== null"
          :reserve-error-line="false"
          @update:model-value="onDescriptionInput"
        />
        <p class="mail-passwords-hint">用一个你能认出的名字，比如正在使用的邮件客户端。</p>
        <UButton type="submit" :loading="busy" :disabled="busy || created !== null">创建</UButton>
      </form>
    </template>

    <ConfirmDialog
      v-model="deleteOpen"
      kind="danger"
      title="删除应用密码"
      :message="deleteMessage"
      confirm-label="删除"
      @confirm="confirmDelete"
    />
  </div>
</template>
<style scoped>
.mail-passwords { display: grid; gap: var(--unself-space-4); min-width: 0; }
.mail-passwords-loading,
.mail-passwords-note,
.mail-passwords-empty {
  margin: 0;
  color: var(--unself-color-text-secondary);
  font-size: var(--unself-font-size-sm);
  line-height: 1.6;
}
.mail-passwords-error-box {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--unself-space-3);
  padding: var(--unself-space-3) var(--unself-space-4);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-danger-soft);
}
.mail-passwords-error { margin: 0; color: var(--unself-color-danger); font-size: var(--unself-font-size-sm); }
.mail-passwords-created {
  display: grid;
  gap: var(--unself-space-3);
  padding: var(--unself-space-4);
  border: 1px solid var(--unself-color-primary);
  border-radius: var(--unself-radius-lg);
  background: var(--unself-color-primary-soft);
}
.mail-passwords-created-title { display: flex; align-items: center; gap: var(--unself-space-2); color: var(--unself-color-primary); }
.mail-passwords-created-title h3 { margin: 0; font-size: var(--unself-font-size-base); font-weight: 600; }
.mail-passwords-created-text { margin: 0; color: var(--unself-color-text); font-size: var(--unself-font-size-sm); line-height: 1.6; }
.mail-passwords-secret {
  display: block;
  padding: var(--unself-space-3);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-bg);
  color: var(--unself-color-text);
  font-family: ui-monospace, monospace;
  font-size: var(--unself-font-size-sm);
  line-height: 1.5;
  overflow-x: auto;
  word-break: break-all;
  user-select: all;
}
.mail-passwords-created-actions { display: flex; flex-wrap: wrap; gap: var(--unself-space-2); }
.mail-passwords-list { display: grid; gap: var(--unself-space-2); margin: 0; padding: 0; list-style: none; }
.mail-passwords-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--unself-space-3);
  padding: var(--unself-space-3) var(--unself-space-4);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-bg);
}
.mail-passwords-item-main { display: grid; gap: var(--unself-space-1); min-width: 0; }
.mail-passwords-item-description { color: var(--unself-color-text); font-size: var(--unself-font-size-base); overflow-wrap: anywhere; }
.mail-passwords-item-date { color: var(--unself-color-text-secondary); font-size: var(--unself-font-size-xs); }
.mail-passwords-delete { flex: none; min-height: var(--unself-touch-target); }
.mail-passwords-form { display: grid; justify-items: start; gap: var(--unself-space-3); }
.mail-passwords-form > :first-child { width: 100%; }
.mail-passwords-hint { margin: 0; color: var(--unself-color-text-secondary); font-size: var(--unself-font-size-sm); line-height: 1.6; }
</style>
