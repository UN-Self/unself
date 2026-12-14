<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import EventQuery from './components/EventQuery.vue'
import InviteLanding from './components/InviteLanding.vue'
import { mountPrefix, setTokenProvider } from './lib/api'
import { setMemberProvider, setSelfIdProvider } from './lib/directory'
import { createCalendarSession } from './lib/session'

/**
 * 模块页外壳：只做握手与错误展示，日历本体交给 EventQuery。
 * 没有假数据兜底——握手失败就亮错误（评审 #2：生产包不得静默换假数据）。
 * 落点路径剥掉挂载前缀后首段是 i：分享链接落地页（没有 vue-router，按 pathname 分一次）。
 */
const handshakeError = ref('')
const handshakeReady = ref(false)
const handshakeConnecting = ref(true)
const inviteToken = ref('')

const session = createCalendarSession()
setTokenProvider(() => session.getToken())
// 邀请弹窗要列成员：名单只能靠会话里的模块 token 去 core 的成员目录取
setMemberProvider((keyword) => session.listMembers(keyword))
// 名单含自己（详情卡要看自己那行），但选人候选要排掉自己：身份从会话 claims.sub 取
setSelfIdProvider(() => session.getUserId())

onBeforeUnmount(() => session.dispose())

function resolveRoute(): void {
  const rest = location.pathname.slice(mountPrefix().length)
  const raw = rest.match(/^\/i\/([^/]+)\/?$/)?.[1]
  if (!raw) return
  try {
    inviteToken.value = decodeURIComponent(raw)
  } catch {
    // 裸 % 之类的坏编码：当链接无效，不白屏
  }
}

let connecting: Promise<void> | null = null

function connect(): Promise<void> {
  connecting ??= (async () => {
    handshakeError.value = ''
    handshakeConnecting.value = true
    try {
      await session.handshake()
      handshakeReady.value = true
    } catch (err) {
      handshakeError.value = err instanceof Error ? err.message : String(err)
    } finally {
      handshakeConnecting.value = false
      connecting = null
    }
  })()
  return connecting
}

resolveRoute()
void connect()

/** 落地页重试：重新握手，成功后组件按 ready 再拉一次。 */
function retry(): void {
  handshakeReady.value = false
  void connect()
}
</script>

<template>
  <main class="page">
    <InviteLanding
      v-if="inviteToken"
      :token="inviteToken"
      :ready="handshakeReady"
      :connecting="handshakeConnecting"
      @retry="retry"
    />
    <template v-else>
      <p v-if="handshakeError" class="msg err">{{ handshakeError }}</p>
      <p v-else-if="!handshakeReady" class="msg">正在连接平台…</p>
      <EventQuery v-if="handshakeReady" />
    </template>
  </main>
</template>

<style>
/* 日历铺满模块区域：壳里是 iframe，高度得从根节点一路传下来 */
html,
body,
#app {
  block-size: 100%;
  margin: 0;
}
</style>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  block-size: 100%;
  min-block-size: 0;
  font-family: var(--unself-font-family, system-ui);
  color: var(--unself-color-text, #1c1917);
  background: var(--unself-color-bg, #faf9f7);
}

.msg {
  margin: var(--unself-space-6, 24px);
  font-size: var(--unself-font-size-sm, 13px);
  color: var(--unself-color-text-secondary, #78716c);
}

.err { color: var(--unself-color-danger, #dc2626); }
</style>
