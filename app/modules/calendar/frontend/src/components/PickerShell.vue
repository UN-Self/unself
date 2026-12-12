<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

/**
 * 所有选择器共用的浮层外壳：圆角卡片 + 阴影，点外面或按 Esc 关掉。
 * 和平台其它浮层一个形状，不用浏览器原生的那个白底大方块。
 */
/** 关掉的原因要分开：点外面＝确认当前选择，Esc＝放弃这次选择。 */
const emit = defineEmits<{ close: [reason: 'outside' | 'escape'] }>()
const root = ref<HTMLElement | null>(null)

function onPointerDown(event: MouseEvent): void {
  if (!root.value) return
  if (!root.value.contains(event.target as Node)) emit('close', 'outside')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close', 'escape')
}

onMounted(() => {
  document.addEventListener('mousedown', onPointerDown)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onPointerDown)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div ref="root" class="float">
    <slot />
  </div>
</template>

<style scoped>
.float {
  position: absolute;
  z-index: 20;
  inset-block-start: calc(100% + var(--unself-space-2));
  inset-inline-start: 0;
  padding: var(--unself-space-3);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-lg);
  box-shadow: var(--unself-shadow-pop);
}
</style>
