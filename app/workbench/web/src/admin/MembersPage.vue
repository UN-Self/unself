<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, ref } from 'vue'
import { Ban, CircleCheck, KeyRound, Mail, TriangleAlert } from 'lucide-vue-next'

import { UButton, UErrorCard, USkeleton } from '@unself/ui'

import ConfirmDialog from '../components/ConfirmDialog.vue'
import { resetMemberPassword } from '../lib/builtin-auth-api'
import { fetchMembers, resendMemberActivation, setMemberStatus, type AdminMember, type ApiError } from '../lib/admin-api'
import { useAsyncLoad } from '../lib/use-async-load'

/**
 * 管理台成员页（#17 + issue-A）：全量列表 + 停用/启用 + 内置用户重置密码。
 * 不做：编辑、删除、搜索、分页、批量（M1 范围外）。
 */

// #142：加载三态样板收编 use-async-load（phase/loadError 变量名不变，模板零改动）
const { phase, loadError, data: members } = useAsyncLoad<AdminMember[]>(fetchMembers, { initial: [] })
/** 正在翻转状态的成员 id（按钮禁用防连点）。 */
const busyId = ref<string | null>(null)
/** 动作失败/成功的人话提示（行内展示；列表加载失败才用错误卡）。 */
const actionError = ref<string | null>(null)
const actionNotice = ref<string | null>(null)

/**
 * 停用改站内确认（#192 F6 去原生弹窗）：只开弹层不发改，确认后才 disable；
 * 启用是恢复性操作，仍直接执行。
 */
const disableTarget = ref<AdminMember | null>(null)
const disableOpen = computed({
  get: () => disableTarget.value !== null,
  set: (open: boolean) => {
    if (!open) disableTarget.value = null
  },
})

/** 重置密码改站内弹层（#192 F6：去 window.prompt；长度/一致性前置校验在 ConfirmDialog）。 */
const resetTarget = ref<AdminMember | null>(null)
const resetOpen = computed({
  get: () => resetTarget.value !== null,
  set: (open: boolean) => {
    if (!open) resetTarget.value = null
  },
})

async function onToggle(member: AdminMember): Promise<void> {
  const disabling = member.status === 'active'
  if (disabling) {
    disableTarget.value = member
    return
  }
  await runToggle(member, false)
}

/** 确认停用（ConfirmDialog confirm 后回调）。 */
async function onDisableConfirm(): Promise<void> {
  const member = disableTarget.value
  if (!member) return
  disableTarget.value = null
  await runToggle(member, true)
}

async function runToggle(member: AdminMember, disabling: boolean): Promise<void> {
  busyId.value = member.id
  actionError.value = null
  actionNotice.value = null
  try {
    const result = await setMemberStatus(member.id, disabling ? 'disabled' : 'active')
    member.status = disabling ? 'disabled' : 'active'
    member.mail_status = result.mail_status
  } catch (err) {
    actionError.value = (err as ApiError).message
  } finally {
    busyId.value = null
  }
}

/**
 * 重置内置登录密码（issue-A，决策 29）：管理员手动设新密码（无邮件实例唯一恢复路径）。
 * OIDC 用户由服务端 409 人话回绝（前端不预判，权限与真值以服务端为准）。
 */
async function onResendActivation(member: AdminMember): Promise<void> {
  busyId.value = member.id; actionError.value = null; actionNotice.value = null;
  try { await resendMemberActivation(member.id); actionNotice.value = '已提交后台发送；若新人未收到，可让其从邀请链接重新获取激活链接' } catch (err) { const error = err as ApiError; actionError.value = error.detail ?? error.message } finally { busyId.value = null }
}

/** 打开重置密码弹层（#192 F6：站内输入替代 window.prompt）。 */
function onResetPassword(member: AdminMember): void {
  resetTarget.value = member
}

/** 确认重置（ConfirmDialog 带前置校验后回调；空值防御仍在）。 */
async function onResetConfirm(password: string): Promise<void> {
  const member = resetTarget.value
  if (!member || password.length === 0) return
  resetTarget.value = null
  const name = member.display_name ?? member.id
  busyId.value = member.id
  actionError.value = null
  actionNotice.value = null
  try {
    await resetMemberPassword(member.id, password)
    actionNotice.value = `已重置 ${name} 的登录密码`
  } catch (err) {
    actionError.value = (err as Error).message
  } finally {
    busyId.value = null
  }
}

function disableHint(member: AdminMember): string {
  const name = member.display_name ?? member.email ?? member.id
  return `确定停用 ${name}？停用后该成员将无法登录；邮箱会同时请求停用，结果在成员列表显示，失败时标「邮件未成功」，需到邮局后台手动处理。`
}

function statusText(status: AdminMember['status']): string {
  return status === 'active' ? '正常' : '已停用'
}

/**
 * 邮箱侧状态文案（#385）：邮件请求与成员状态翻转同时发出、结果后台回填。
 * 未配置开户或无邮箱时 mail_status 为 null，不提示失败。
 */
function mailStatusText(member: AdminMember): string {
  if (member.mail_status === 'failed') return '邮件未成功'
  if (member.mail_status === 'pending') return '邮箱处理中'
  if (member.mail_status === 'ok') return member.status === 'disabled' ? '邮箱已停用' : '邮箱已启用'
  return member.email ? '邮箱未联动' : '无邮箱'
}

function mailStatusTitle(member: AdminMember): string {
  if (member.mail_status === 'failed') return '邮箱联动失败，请到邮局后台手动处理'
  if (member.mail_status === 'pending') return '邮箱请求已发出，刷新列表查看结果'
  if (member.mail_status === 'ok') return '最近一次邮箱联动成功'
  return '未配置邮箱开户或该成员无邮箱，无需联动'
}

function mailStatusBadgeClass(member: AdminMember): string {
  if (member.mail_status === 'failed') return 'badge-warn'
  if (member.mail_status === 'ok') return 'badge-ok'
  return 'badge-muted'
}
</script>

<template>
  <div>
    <h1 class="page-title">成员</h1>

    <USkeleton v-if="phase === 'loading'" class="page-skeleton" />

    <UErrorCard
      v-else-if="phase === 'error'"
      :title="'成员列表加载失败'"
      :message="loadError?.message"
      :request-id="loadError?.requestId"
      :detail="loadError?.detail"
    />

    <div v-else class="member-list">
      <p v-if="actionError" class="form-alert" role="alert">{{ actionError }}</p>
      <p v-if="actionNotice" class="form-ok" role="status">{{ actionNotice }}</p>

      <p v-if="members.length === 0" class="page-empty">还没有成员</p>

      <div v-for="member in members" :key="member.id" class="member-row">
        <div class="member-who">
          <span class="member-name">{{ member.display_name ?? '（未设置名字）' }}</span>
          <span class="member-email">{{ member.email ?? '无邮箱' }}</span>
        </div>
        <span class="badge" :class="member.status === 'active' ? 'badge-ok' : 'badge-muted'">
          {{ statusText(member.status) }}
        </span>
        <span
          class="badge mail-badge"
          :class="mailStatusBadgeClass(member)"
          :title="mailStatusTitle(member)"
          data-test="mail-status"
        >
          <TriangleAlert v-if="member.mail_status === 'failed'" :size="12" aria-hidden="true" />
          {{ mailStatusText(member) }}
        </span>
        <span class="badge" :class="member.role === 'admin' ? 'badge-admin' : 'badge-muted'">
          {{ member.role === 'admin' ? '管理员' : '成员' }}
        </span>
        <span class="member-joined">加入于 {{ member.created_at }}</span>
        <div class="member-actions">
          <UButton v-if="member.status === 'active'" variant="outline" size="sm" :disabled="busyId !== null" @click="onResendActivation(member)"><Mail :size="14" aria-hidden="true" />重发激活邮件</UButton>
          <UButton
            variant="outline"
            size="sm"
            :disabled="busyId !== null"
            @click="onResetPassword(member)"
          >
            <KeyRound :size="14" aria-hidden="true" />
            重置密码
          </UButton>
          <UButton
            :variant="member.status === 'active' ? 'outline' : 'primary'"
            size="sm"
            :disabled="busyId !== null"
            @click="onToggle(member)"
          >
            <Ban v-if="member.status === 'active'" :size="14" aria-hidden="true" />
            <CircleCheck v-else :size="14" aria-hidden="true" />
            {{ member.status === 'active' ? '停用' : '启用' }}
          </UButton>
        </div>
      </div>
    </div>

    <!-- 停用二次确认（#192 F6：站内确认替代 window.confirm） -->
    <ConfirmDialog
      v-model="disableOpen"
      kind="danger"
      title="停用成员"
      :message="disableTarget ? disableHint(disableTarget) : ''"
      confirm-label="停用"
      @confirm="onDisableConfirm"
    />

    <!-- 重置密码（#192 F6：站内输入替代 window.prompt；长度/一致性前置校验在弹层内） -->
    <ConfirmDialog
      v-model="resetOpen"
      with-password
      title="重置登录密码"
      :message="resetTarget ? `为 ${resetTarget.display_name ?? resetTarget.email ?? resetTarget.id} 设置新的登录密码` : ''"
      confirm-label="重置"
      @confirm="onResetConfirm"
    />
  </div>
</template>

<style scoped>
@import './page.css';

.mail-badge {
  gap: var(--unself-space-1);
}
.member-list {
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-2);
}
.member-row {
  display: flex;
  align-items: center;
  gap: var(--unself-space-3);
  padding: var(--unself-space-3) var(--unself-space-4);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-lg);
  background: var(--unself-color-bg);
}
.member-who {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.member-name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.member-email {
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.member-joined {
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
  white-space: nowrap;
}
.member-actions {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  flex-wrap: wrap;
}
.form-ok {
  margin: 0;
  padding: var(--unself-space-2) var(--unself-space-3);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-primary-soft);
  color: var(--unself-color-text);
  font-size: var(--unself-font-size-sm);
}

@media (max-width: 768px) {
  .member-row {
    flex-wrap: wrap;
  }
  .member-who {
    flex-basis: 100%;
  }
  .member-joined {
    flex: 1;
  }
}
</style>
