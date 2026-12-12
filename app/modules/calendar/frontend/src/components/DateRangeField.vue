<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { CalendarDays } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import PickerShell from './PickerShell.vue'

/**
 * 日期区间选择：一个按钮、一张月历卡片。
 * 卡片里第一下点＝开始日，第二下点＝结束日（点同年同日就是单日）；
 * 点卡片外面＝确认当前选择并收回，Esc＝放弃这次选择。
 */
const props = defineProps<{ start: string; end: string; timezone: string }>()
const emit = defineEmits<{ 'update:start': [value: string]; 'update:end': [value: string] }>()

const open = ref(false)
const view = ref(props.start.slice(0, 7))
const pendingStart = ref<string | null>(null)


const weekdays = ['一', '二', '三', '四', '五', '六', '日']

const today = computed(() => new Intl.DateTimeFormat('en-CA', {
  timeZone: props.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date()))

/** 按钮上写得短些（同一年不重复年份），一行才放得下日期 + 时刻 + 全天。 */
function zhDate(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number]
  const sameYear = String(year) === today.value.slice(0, 4)
  return sameYear ? `${month}月${day}日` : `${year}年${month}月${day}日`
}

const label = computed(() => {
  if (props.start === props.end) return zhDate(props.start)
  // 同月只写一次月份，日期区间才和后面的时刻挤在同一行
  const [startYear, startMonth] = props.start.split('-') as [string, string, string]
  const [endYear, endMonth, endDay] = props.end.split('-') as [string, string, string]
  if (startYear === endYear && startMonth === endMonth) {
    return `${zhDate(props.start)} – ${endDay}日`
  }
  return `${zhDate(props.start)} – ${zhDate(props.end)}`
})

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

function state(iso: string): 'start' | 'end' | 'between' | '' {
  if (pendingStart.value !== null) {
    if (iso === pendingStart.value) return 'start'
    const low = pendingStart.value < iso ? pendingStart.value : iso
    const high = pendingStart.value < iso ? iso : pendingStart.value
    if (iso > low && iso < high) return 'between'
    return ''
  }
  const low = props.start < props.end ? props.start : props.end
  const high = props.start < props.end ? props.end : props.start
  if (iso === low) return 'start'
  if (iso === high && high !== low) return 'end'
  if (iso > low && iso < high) return 'between'
  return ''
}

function commit(from: string, to: string): void {
  const start = from <= to ? from : to
  const end = from <= to ? to : from
  emit('update:start', start)
  emit('update:end', end)
}

function pick(iso: string): void {
  // 第一下定起点，第二下定终点；已经是区间了就不再等你点第三下
  if (pendingStart.value === null) {
    if (props.start !== props.end) {
      // 已有一个区间时，第一下直接开始新的
      commit(iso, iso)
      return
    }
    pendingStart.value = iso
    return
  }
  commit(pendingStart.value, iso)
  pendingStart.value = null
  open.value = false
}

function toggle(): void {
  if (open.value) {
    open.value = false
    return
  }
  view.value = props.start.slice(0, 7)
  pendingStart.value = null
  open.value = true
}

function close(reason: 'outside' | 'escape'): void {
  // 点外面＝认下这一下（单日），Esc＝当作没点
  if (reason === 'outside' && pendingStart.value !== null) {
    commit(pendingStart.value, pendingStart.value)
  }
  pendingStart.value = null
  open.value = false
}
</script>

<template>
  <div class="field">
    <button type="button" class="trigger" @click="toggle">
      <span>{{ label }}</span>
      <CalendarDays :size="14" class="glyph" aria-hidden="true" />
    </button>

    <PickerShell v-if="open" @close="close">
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
          :class="[state(cell.iso), { outside: !cell.inMonth, today: cell.iso === today }]"
          @click="pick(cell.iso)"
        >
          {{ cell.day }}
        </button>
      </div>
      <p v-if="pendingStart" class="hint">再点一天作为结束日</p>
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
.day.between { background: var(--unself-color-primary-soft); border-radius: 0; }

.day.start,
.day.end {
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  font-weight: 600;
}

.day.start:hover,
.day.end:hover { background: var(--unself-color-primary-hover); }

.hint {
  margin: var(--unself-space-2) 0 0;
  font-size: var(--unself-font-size-2xs);
  color: var(--unself-color-text-tertiary);
}

@media (prefers-reduced-motion: reduce) {
  .trigger { transition: none; }
}
</style>
