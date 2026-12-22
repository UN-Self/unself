<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

export interface ToolbarItem {
  id: string
  label: string
  title?: string
}

const props = defineProps<{
  x: number
  y: number
  items: ToolbarItem[]
  visible: boolean
}>()

const emit = defineEmits<{
  select: [id: string]
  dismiss: []
}>()

const MARGIN = 12
const root = ref<HTMLElement | null>(null)
const width = ref(0)
const viewportWidth = ref(typeof window === 'undefined' ? 1024 : window.innerWidth)
const viewportHeight = ref(typeof window === 'undefined' ? 768 : window.innerHeight)

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

const positionStyle = computed(() => {
  const maxLeft = viewportWidth.value - MARGIN - width.value
  const left = clamp(props.x - width.value / 2, MARGIN, maxLeft)
  const top = clamp(props.y, MARGIN, viewportHeight.value - MARGIN - 44)
  return {
    left: `${left}px`,
    top: `${top}px`,
    maxWidth: `calc(100vw - ${MARGIN * 2}px)`,
  }
})

function measure(): void {
  width.value = root.value?.getBoundingClientRect().width ?? 0
}

function onResize(): void {
  viewportWidth.value = window.innerWidth
  viewportHeight.value = window.innerHeight
  measure()
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.visible) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('dismiss')
  }
}

function choose(id: string): void {
  emit('select', id)
}

onMounted(() => {
  window.addEventListener('resize', onResize)
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize)
  window.removeEventListener('keydown', onKeydown)
})

watch(
  () => [props.visible, props.x, props.y, props.items.length],
  async () => {
    await nextTick()
    measure()
  },
  { immediate: true },
)
</script>

<template>
  <div
    v-if="visible && items.length > 0"
    ref="root"
    class="selection-toolbar"
    role="toolbar"
    aria-label="选区工具条"
    :style="positionStyle"
  >
    <button
      v-for="item in items"
      :key="item.id"
      type="button"
      class="toolbar-btn"
      :title="item.title ?? item.label"
      :aria-label="item.title ?? item.label"
      @mousedown.prevent
      @click="choose(item.id)"
    >
      {{ item.label }}
    </button>
  </div>
</template>

<style scoped>
.selection-toolbar {
  position: fixed;
  z-index: 90;
  display: flex;
  align-items: center;
  gap: var(--unself-space-1);
  padding: var(--unself-space-1);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-surface);
  color: var(--unself-color-text);
  box-shadow: var(--unself-shadow-pop);
  overflow-x: auto;
  animation: toolbar-enter var(--unself-duration-fast) var(--unself-ease-out);
}
.toolbar-btn {
  flex: none;
  min-height: 32px;
  padding: 0 var(--unself-space-2);
  border: 0;
  border-radius: var(--unself-radius-sm);
  background: transparent;
  color: var(--unself-color-text);
  font-size: var(--unself-font-size-sm);
  cursor: pointer;
}
.toolbar-btn:hover {
  background: var(--unself-color-surface-hover);
}
.toolbar-btn:focus-visible {
  outline: var(--unself-focus-ring);
  outline-offset: 1px;
}
@keyframes toolbar-enter {
  from {
    opacity: 0;
    transform: translateY(2px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
@media (prefers-reduced-motion: reduce) {
  .selection-toolbar {
    animation: none;
  }
}
</style>
