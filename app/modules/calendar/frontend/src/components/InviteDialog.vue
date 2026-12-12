<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { UserPlus, X } from 'lucide-vue-next'
import { onMounted, ref } from 'vue'
import { ApiError, AuthExpiredError, inviteEvent } from '../lib/api'

/**
 * 邀请一个人：一个输入框 + 确认。拿不到成员列表接口，所以不做成员选择器。
 * 输入 userId 或用户名，服务端认哪个都行。
 */
const props = defineProps<{ eventId: string }>()
const emit = defineEmits<{ close: []; invited: []; authExpired: [] }>()

const userId = ref('')
const busy = ref(false)
const error = ref('')
const input = ref<HTMLInputElement | null>(null)

onMounted(() => input.value?.focus())

function describe(err: unknown): string {
  if (err instanceof ApiError) {
    const messages: Record<string, string> = {
      user_not_found: '找不到这个用户',
      forbidden: '只有发布者可以邀请',
      user_id_required: '要填对方账号',
    }
    return (err.code && messages[err.code]) ?? err.message
  }
  return '邀请失败，请重试'
}

async function submit(): Promise<void> {
  const target = userId.value.trim()
  error.value = ''
  if (!target) {
    input.value?.focus()
    return
  }
  busy.value = true
  try {
    await inviteEvent(props.eventId, target)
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
          v-model="userId"
          type="text"
          placeholder="对方账号"
          aria-label="对方账号"
          autocomplete="off"
          spellcheck="false"
        />
      </div>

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
  inline-size: min(360px, 100%);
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
  margin-block-end: var(--unself-space-3);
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

@media (prefers-reduced-motion: reduce) {
  .row input, button { transition: none; }
}
</style>
