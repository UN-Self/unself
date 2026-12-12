<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { Clock } from 'lucide-vue-next'
import { nextTick, ref, watch } from 'vue'
import PickerShell from './PickerShell.vue'

/**
 * 时刻选择：两列滚动（时 / 分），选中项用主题色圆角块标出。
 * 不用 <input type="time">，因为它的下拉是浏览器自绘的方框，和主题对不上。
 */
const props = defineProps<{ modelValue: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const open = ref(false)
const hoursRef = ref<HTMLElement | null>(null)
const minutesRef = ref<HTMLElement | null>(null)

const hours = Array.from({ length: 24 }, (_, index) => String(index).padStart(2, '0'))
const minutes = Array.from({ length: 60 }, (_, index) => String(index).padStart(2, '0'))

const selectedHour = () => props.modelValue.slice(0, 2)
const selectedMinute = () => props.modelValue.slice(3, 5)

async function scrollToSelected(): Promise<void> {
  await nextTick()
  for (const [container, value] of [
    [hoursRef.value, selectedHour()],
    [minutesRef.value, selectedMinute()],
  ] as const) {
    if (!container) continue
    const target = container.querySelector<HTMLElement>(`[data-value="${value}"]`)
    if (!target) continue
    container.scrollTop = target.offsetTop - container.clientHeight / 2 + target.clientHeight / 2
  }
}

async function toggle(): Promise<void> {
  open.value = !open.value
  if (open.value) await scrollToSelected()
}

watch(open, (value) => {
  if (value) void scrollToSelected()
})

function pickHour(hour: string): void {
  emit('update:modelValue', `${hour}:${selectedMinute()}`)
}

function pickMinute(minute: string): void {
  emit('update:modelValue', `${selectedHour()}:${minute}`)
}
</script>

<template>
  <div class="field">
    <button type="button" class="trigger" @click="toggle">
      <span>{{ modelValue }}</span>
      <Clock :size="14" class="glyph" aria-hidden="true" />
    </button>

    <PickerShell v-if="open" @close="open = false">
      <div class="columns">
        <div ref="hoursRef" class="column" role="listbox" aria-label="小时">
          <button
            v-for="hour in hours"
            :key="hour"
            type="button"
            class="item"
            :data-value="hour"
            :class="{ selected: hour === selectedHour() }"
            @click="pickHour(hour)"
          >
            {{ hour }}
          </button>
        </div>
        <div ref="minutesRef" class="column" role="listbox" aria-label="分钟">
          <button
            v-for="minute in minutes"
            :key="minute"
            type="button"
            class="item"
            :data-value="minute"
            :class="{ selected: minute === selectedMinute() }"
            @click="pickMinute(minute)"
          >
            {{ minute }}
          </button>
        </div>
      </div>
    </PickerShell>
  </div>
</template>

<style scoped>
.field { position: relative; }

.trigger {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  font: inherit;
  font-size: var(--unself-font-size-base);
  color: var(--unself-color-text);
  background: var(--unself-color-bg);
  border: 1px solid transparent;
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-1) var(--unself-space-2);
  cursor: pointer;
  transition: border-color var(--unself-duration-fast) var(--unself-ease-out);
}

.trigger:hover { background: var(--unself-color-surface-hover); }
.trigger:focus-visible { outline: none; border-color: var(--unself-color-primary); }
.glyph { color: var(--unself-color-text-tertiary); }

.columns {
  display: flex;
  gap: var(--unself-space-1);
}

.column {
  display: flex;
  flex-direction: column;
  gap: 2px;
  inline-size: 56px;
  max-block-size: 196px;
  overflow-y: auto;
  scrollbar-width: thin;
  scroll-snap-type: y proximity;
}

.item {
  flex: none;
  block-size: 30px;
  font: inherit;
  font-size: var(--unself-font-size-sm);
  font-variant-numeric: tabular-nums;
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-md);
  cursor: pointer;
  scroll-snap-align: center;
}

.item:hover { background: var(--unself-color-surface-hover); }

.item.selected {
  color: var(--unself-color-primary);
  background: var(--unself-color-primary-soft);
  font-weight: 600;
}

@media (prefers-reduced-motion: reduce) {
  .trigger { transition: none; }
}
</style>
