<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import EventQuery from './components/EventQuery.vue'
import { setTokenProvider } from './lib/api'
import { setMemberProvider } from './lib/directory'
import { createCalendarSession } from './lib/session'

/**
 * 模块页外壳：只做握手与错误展示，日历本体交给 EventQuery。
 * 没有假数据兜底——握手失败就亮错误（评审 #2：生产包不得静默换假数据）。
 */
const handshakeError = ref('')
const handshakeReady = ref(false)

const session = createCalendarSession()
setTokenProvider(() => session.getToken())
// 邀请弹窗要列成员：名单只能靠会话里的模块 token 去 core 的成员目录取
setMemberProvider((keyword) => session.listMembers(keyword))

onBeforeUnmount(() => session.dispose())

void (async () => {
  try {
    await session.handshake()
    handshakeReady.value = true
  } catch (err) {
    handshakeError.value = err instanceof Error ? err.message : String(err)
  }
})()
</script>

<template>
  <main class="page">
    <p v-if="handshakeError" class="msg err">{{ handshakeError }}</p>
    <p v-else-if="!handshakeReady" class="msg">正在连接平台…</p>
    <EventQuery v-if="handshakeReady" />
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
