<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, ref } from 'vue'
import PickerShell from './PickerShell.vue'

/**
 * 单日选择：一个按钮 + 一张月历卡片，点一天就跳过去、卡片自动收回。
 * 和日期区间选择同一个外壳，不用浏览器原生的日期弹窗。
 */
const props = defineProps<{ modelValue: string; timezone: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const open = ref(false)
const view = ref(props.modelValue.slice(0, 7))

const weekdays = ['一', '二', '三', '四', '五', '六', '日']

const today = computed(() => new Intl.DateTimeFormat('en-CA', {
  timeZone: props.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date()))

/** 6 行 × 7 列，含前后补位；全部按 UTC 算，避免本地时区偏移。 */
const cells = computed(() => {
  const [year, month] = view.value.split('-').map(Number) as [number, number]
  const firstOfMonth = Date.UTC(year, month - 1, 1)
  const leading = (new Date(firstOfMonth).getUTCDay() + 6) % 7
  const start = firstOfMonth - leading * 86_400_000
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start + index * 86_400_000)
    return {
      iso: date.toISOString().slice(0, 10),
      day: date.getUTCDate(),
      inMonth: date.getUTCMonth() === month - 1,
    }
  })
})

const monthLabel = computed(() => {
  const [year, month] = view.value.split('-').map(Number) as [number, number]
  return `${year}年${month}月`
})

function shiftMonth(delta: number): void {
  const [year, month] = view.value.split('-').map(Number) as [number, number]
  const next = new Date(Date.UTC(year, month - 1 + delta, 1))
  view.value = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`
}

function toggle(): void {
  if (open.value) {
    open.value = false
    return
  }
  view.value = props.modelValue.slice(0, 7)
  open.value = true
}

function pick(iso: string): void {
  emit('update:modelValue', iso)
  open.value = false
}
</script>

<template>
  <div class="field">
    <button type="button" class="trigger" :aria-label="`选择日期 ${modelValue}`" @click="toggle">
      <slot>{{ modelValue }}</slot>
    </button>

    <PickerShell v-if="open" @close="open = false">
      <div class="head">
        <button type="button" class="nav" aria-label="上个月" @click="shiftMonth(-1)">‹</button>
        <span class="label">{{ monthLabel }}</span>
        <button type="button" class="nav" aria-label="下个月" @click="shiftMonth(1)">›</button>
      </div>
      <div class="grid">
        <span v-for="name in weekdays" :key="name" class="weekday">{{ name }}</span>
        <button
          v-for="cell in cells"
          :key="cell.iso"
          type="button"
          class="day"
          :class="{ outside: !cell.inMonth, today: cell.iso === today, picked: cell.iso === modelValue }"
          @click="pick(cell.iso)"
        >
          {{ cell.day }}
        </button>
      </div>
    </PickerShell>
  </div>
</template>

<style scoped>
.field { position: relative; }

.trigger {
  font: inherit;
  font-size: inherit;
  font-weight: inherit;
  color: inherit;
  background: transparent;
  border: 0;
  padding: 0;
  cursor: pointer;
  transition: color var(--unself-duration-fast) var(--unself-ease-out);
}

.trigger:hover { color: var(--unself-color-primary); }

.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--unself-space-2);
  margin-block-end: var(--unself-space-2);
}

.label {
  font-size: var(--unself-font-size-sm);
  font-weight: 600;
  color: var(--unself-color-text);
}

.nav {
  inline-size: 26px;
  block-size: 26px;
  font: inherit;
  font-size: var(--unself-font-size-base);
  color: var(--unself-color-text-secondary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.nav:hover { background: var(--unself-color-surface-hover); }

.grid {
  display: grid;
  grid-template-columns: repeat(7, 28px);
  gap: 2px;
}

.weekday {
  inline-size: 28px;
  block-size: 22px;
  font-size: var(--unself-font-size-2xs);
  line-height: 22px;
  text-align: center;
  color: var(--unself-color-text-tertiary);
}

.day {
  inline-size: 28px;
  block-size: 28px;
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-md);
  cursor: pointer;
}

.day:hover { background: var(--unself-color-surface-hover); }
.day.outside { color: var(--unself-color-text-tertiary); }
.day.today { color: var(--unself-color-primary); font-weight: 600; }

.day.picked {
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  font-weight: 600;
}

.day.picked:hover { background: var(--unself-color-primary-hover); }

@media (prefers-reduced-motion: reduce) {
  .trigger { transition: none; }
}
</style>
