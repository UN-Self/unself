<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, type Component } from 'vue'
import {
  Code,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Type,
} from 'lucide-vue-next'

import { SLASH_COMMANDS, type SlashCommand } from '../lib/docs-block-commands'

const props = defineProps<{
  open: boolean
  query: string
  x: number
  y: number
}>()

const emit = defineEmits<{
  select: [id: string]
  close: []
}>()

const ICONS: Record<string, Component> = {
  Type,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  Quote,
  Code,
  Minus,
  Pilcrow,
}

const MARGIN = 12
const root = ref<HTMLElement | null>(null)
const panelWidth = ref(260)
const panelHeight = ref(280)
const viewportWidth = ref(typeof window === 'undefined' ? 1024 : window.innerWidth)
const viewportHeight = ref(typeof window === 'undefined' ? 768 : window.innerHeight)
const activeIndex = ref(0)

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

function matches(command: SlashCommand, query: string): boolean {
  const tokens = normalize(query).split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = `${command.id} ${command.label} ${command.hint ?? ''}`.toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

const filtered = computed(() => SLASH_COMMANDS.filter((command) => matches(command, props.query)))

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

const positionStyle = computed(() => {
  const maxLeft = viewportWidth.value - MARGIN - panelWidth.value
  const maxTop = viewportHeight.value - MARGIN - panelHeight.value
  return {
    left: `${clamp(props.x, MARGIN, maxLeft)}px`,
    top: `${clamp(props.y, MARGIN, maxTop)}px`,
    maxWidth: `calc(100vw - ${MARGIN * 2}px)`,
    maxHeight: `calc(100dvh - ${MARGIN * 2}px)`,
  }
})

function iconFor(command: SlashCommand): Component | undefined {
  return command.icon ? ICONS[command.icon] : undefined
}

function measure(): void {
  const rect = root.value?.getBoundingClientRect()
  if (!rect) return
  panelWidth.value = rect.width || panelWidth.value
  panelHeight.value = rect.height || panelHeight.value
}

function resetActive(): void {
  activeIndex.value = filtered.value.length > 0 ? 0 : -1
}

function onResize(): void {
  viewportWidth.value = window.innerWidth
  viewportHeight.value = window.innerHeight
  measure()
}

function move(delta: number): void {
  const count = filtered.value.length
  if (count === 0) return
  const current = activeIndex.value < 0 ? 0 : activeIndex.value
  activeIndex.value = (current + delta + count) % count
}

function choose(id: string): void {
  emit('select', id)
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.open) return
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      event.stopPropagation()
      move(1)
      break
    case 'ArrowUp':
      event.preventDefault()
      event.stopPropagation()
      move(-1)
      break
    case 'Enter': {
      event.preventDefault()
      event.stopPropagation()
      const command = filtered.value[activeIndex.value]
      if (command) emit('select', command.id)
      break
    }
    case 'Escape':
      event.preventDefault()
      event.stopPropagation()
      emit('close')
      break
  }
}

function detach(): void {
  window.removeEventListener('keydown', onKeydown, true)
  window.removeEventListener('resize', onResize)
}

function attach(): void {
  // capture：菜单打开时先于 CodeMirror 吃掉方向键/回车/Esc，避免又插换行又执行命令
  window.addEventListener('keydown', onKeydown, true)
  window.addEventListener('resize', onResize)
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      resetActive()
      attach()
      await nextTick()
      measure()
    } else {
      detach()
      activeIndex.value = -1
    }
  },
  { immediate: true },
)

watch(
  () => props.query,
  () => {
    resetActive()
  },
)

watch(
  () => props.open && filtered.value.length,
  async () => {
    if (!props.open) return
    await nextTick()
    measure()
  },
)

watch(
  () => [props.x, props.y],
  async () => {
    if (!props.open) return
    await nextTick()
    measure()
  },
)

onBeforeUnmount(detach)

defineExpose({ resetActive })
</script>

<template>
  <div
    v-if="open"
    ref="root"
    class="slash-menu"
    role="listbox"
    aria-label="插入块"
    :style="positionStyle"
  >
    <div v-if="filtered.length === 0" class="slash-empty">没有匹配的命令</div>
    <button
      v-for="(command, index) in filtered"
      :key="command.id"
      type="button"
      class="slash-item"
      :class="{ active: index === activeIndex }"
      role="option"
      :aria-selected="index === activeIndex"
      @mousedown.prevent
      @mouseenter="activeIndex = index"
      @click="choose(command.id)"
    >
      <span class="slash-icon" aria-hidden="true">
        <component :is="iconFor(command)" v-if="iconFor(command)" :size="16" :stroke-width="1.8" />
      </span>
      <span class="slash-body">
        <span class="slash-label">{{ command.label }}</span>
        <span v-if="command.hint" class="slash-hint">{{ command.hint }}</span>
      </span>
    </button>
  </div>
</template>

<style scoped>
.slash-menu {
  position: fixed;
  z-index: 91;
  min-width: 220px;
  max-width: min(280px, calc(100vw - var(--unself-space-6)));
  padding: var(--unself-space-1);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-surface);
  color: var(--unself-color-text);
  box-shadow: var(--unself-shadow-pop);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  animation: slash-enter var(--unself-duration-fast) var(--unself-ease-out);
}
.slash-item {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  width: 100%;
  padding: var(--unself-space-2) var(--unself-space-3);
  border: 0;
  border-radius: var(--unself-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.slash-item:hover,
.slash-item.active {
  background: var(--unself-color-surface-hover);
}
.slash-item.active {
  outline: var(--unself-focus-ring);
  outline-offset: -2px;
}
.slash-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  color: var(--unself-color-text-secondary);
}
.slash-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.slash-label {
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
}
.slash-hint {
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
}
.slash-empty {
  padding: var(--unself-space-3);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-tertiary);
  text-align: center;
}
@keyframes slash-enter {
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
  .slash-menu {
    animation: none;
  }
}
</style>
