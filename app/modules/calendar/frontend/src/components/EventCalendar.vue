<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import 'temporal-polyfill/global'
import '@schedule-x/theme-default/dist/index.css'
import { createCalendar, viewDay, viewMonthGrid, viewWeek } from '@schedule-x/calendar'
import { createCalendarControlsPlugin } from '@schedule-x/calendar-controls'
import { createEventsServicePlugin } from '@schedule-x/events-service'
import { ScheduleXCalendar } from '@schedule-x/vue'
import { ChevronLeft, ChevronRight } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import type { CalendarItem } from '../lib/api'
import DateField from './DateField.vue'

/**
 * 月/周/日视图本体 + 工具条。
 * 工具条只留四件东西：今天、前后翻页、当前区间、视图切换——每一件都不用解释。
 * 网格与滚动由 Schedule-X 负责，配色接到平台令牌，不自己画皮。
 */
const props = defineProps<{ events: CalendarItem[]; timezone: string }>()
const emit = defineEmits<{
  select: [item: CalendarItem]
  range: [range: { from: number; to: number }]
  slot: [span: { startAt: number; endAt: number }]
}>()

type CalendarView = 'month' | 'week' | 'day'
const VIEW_LABELS: Record<CalendarView, string> = { month: '月', week: '周', day: '日' }
const VIEW_NAMES: Record<CalendarView, string> = {
  month: viewMonthGrid.name,
  week: viewWeek.name,
  day: viewDay.name,
}

const ZH_CN = {
  Today: '今天',
  Month: '月',
  Week: '周',
  Day: '日',
  List: '列表',
  Date: '日期',
  'Choose Date': '选择日期',
  'MM/DD/YYYY': '年/月/日',
  'Next month': '下个月',
  'Previous month': '上个月',
  'Next period': '下一段',
  'Previous period': '上一段',
  View: '视图',
  'Select View': '选择视图',
  to: '至',
  'Full day- and multiple day events': '全天与多天日程',
  'No events': '没有日程',
  CW: '第 {{week}} 周',
  '+ 1 event': '另有 1 个日程',
  '+ {{n}} events': '另有 {{n}} 个日程',
  'Link to 1 more event on {{date}}': '{{date}} 另有 1 个日程',
  'Link to {{n}} more events on {{date}}': '{{date}} 另有 {{n}} 个日程',
}

const controls = createCalendarControlsPlugin()
const eventsService = createEventsServicePlugin()
const itemsById = new Map<string, CalendarItem>()

const today = (): Temporal.PlainDate => globalThis.Temporal.Now.plainDateISO(props.timezone)
const view = ref<CalendarView>('month')
const anchor = ref<Temporal.PlainDate>(today())

const heading = computed(() => {
  const date = anchor.value
  if (view.value === 'month') return `${date.year}年${date.month}月`
  if (view.value === 'day') return `${date.year}年${date.month}月${date.day}日`
  const first = date.subtract({ days: date.dayOfWeek - 1 })
  const last = first.add({ days: 6 })
  const sameMonth = first.month === last.month
  const tail = `${last.month}月${last.day}日`
  return sameMonth ? `${first.year}年${first.month}月${first.day}日 – ${last.day}日` : `${first.month}月${first.day}日 – ${tail}`
})

const calendar = createCalendar({
  views: [viewMonthGrid, viewWeek, viewDay],
  // createCalendar 的外部配置没有 defaultView，首个视图不生效，靠插件把它切到月视图
  defaultView: 'month',
  selectedDate: today(),
  timezone: props.timezone,
  locale: 'zh-CN',
  translations: { zhCN: ZH_CN },
  firstDayOfWeek: 1,
  isResponsive: false,
  skipAnimations: true,
  dayBoundaries: { start: '06:00', end: '24:00' },
  calendars: {
    schedule: {
      colorName: 'schedule',
      lightColors: {
        main: 'var(--unself-color-primary)',
        container: 'var(--unself-color-primary-soft)',
        onContainer: 'var(--unself-color-text)',
      },
    },
    // 划线态（发布者删了 / 改期替换了）颜色退一档，标题另加删除线
    struck: {
      colorName: 'struck',
      lightColors: {
        main: 'var(--unself-color-border)',
        container: 'var(--unself-color-surface-active)',
        onContainer: 'var(--unself-color-text-tertiary)',
      },
    },
  },
  callbacks: {
    onSelectedDateUpdate(date) {
      // 同上：转成本地 polyfill 的 PlainDate，后面 add/subtract 才不受实现差异影响
      anchor.value = Temporal.PlainDate.from({ year: date.year, month: date.month, day: date.day })
    },
    // 点空白格 → 新建：月视图给日期（排成 1 小时），周/日视图给具体时刻（排成 1 小时）
    onClickDate(date) {
      // 月视图只点到日期：默认落当天 9 点，一小时，跟飞书一致
      const startAt = globalThis.Temporal.PlainDate.from({
        year: date.year, month: date.month, day: date.day,
      }).toZonedDateTime({ timeZone: props.timezone, plainTime: '09:00' }).epochMilliseconds
      emit('slot', { startAt, endAt: startAt + 3_600_000 })
    },
    onClickDateTime(dateTime) {
      const startAt = dateTime.toInstant().epochMilliseconds
      emit('slot', { startAt, endAt: startAt + 3_600_000 })
    },
    onEventClick(event) {
      const item = itemsById.get(String(event.id))
      if (item) emit('select', item)
    },
  },
}, [eventsService, controls])

onMounted(() => controls.setView(VIEW_NAMES.month))

/**
 * 可见区间由视图 + 锚定日算出来，不依赖组件内部回调（它的 polyfill 与本地的不是同一份实例，
 * 拿到手的区间对象不可靠）。月视图按 6 行 × 7 天兜住上下相邻月份的格子。
 */
const visibleRange = computed(() => {
  const date = anchor.value
  const first = view.value === 'month'
    ? date.with({ day: 1 }).subtract({ days: date.with({ day: 1 }).dayOfWeek - 1 })
    : view.value === 'week'
      ? date.subtract({ days: date.dayOfWeek - 1 })
      : date
  const days = view.value === 'month' ? 42 : view.value === 'week' ? 7 : 1
  const millis = (plain: Temporal.PlainDate) => plain.toZonedDateTime(props.timezone).epochMilliseconds
  return { from: millis(first), to: millis(first.add({ days })) }
})

watch(visibleRange, range => emit('range', range), { immediate: true })

function setView(next: CalendarView): void {
  if (next === view.value) return
  view.value = next
  controls.setView(VIEW_NAMES[next])
}

function goToday(): void {
  anchor.value = today()
  controls.setDate(anchor.value)
}

function shift(direction: number): void {
  const from = anchor.value
  anchor.value = view.value === 'month'
    ? from.add({ months: direction })
    : view.value === 'week'
      ? from.add({ days: 7 * direction })
      : from.add({ days: direction })
  controls.setDate(anchor.value)
}

function onPickDate(value: string): void {
  if (!value) return
  anchor.value = Temporal.PlainDate.from(value)
  controls.setDate(anchor.value)
}

watch(() => props.events, items => {
  itemsById.clear()
  eventsService.set(items.map(item => {
    const id = `${item.eventId}-${item.occurrenceStartAt}`
    itemsById.set(id, item)
    const zoned = (ms: number) => globalThis.Temporal.Instant.fromEpochMilliseconds(ms)
      .toZonedDateTimeISO(props.timezone)
    const dateOf = (ms: number, timezone: string) => globalThis.Temporal.Instant
      .fromEpochMilliseconds(ms).toZonedDateTimeISO(timezone).toPlainDate()
    // 三种状态靠视觉区分：待同意虚线边框、已接受与普通条目一样、划线换配色 + 删除线
    const pending = item.relation === 'shared' && !item.struck && item.shareState !== 'accepted'
    return {
      id,
      calendarId: item.struck ? 'struck' : 'schedule',
      _options: {
        additionalClasses: [
          ...(item.struck ? ['is-struck'] : []),
          ...(pending ? ['is-pending'] : []),
        ],
      },
      title: item.event.title,
      start: item.event.allDay ? dateOf(item.occurrenceStartAt, item.event.timezone) : zoned(item.occurrenceStartAt),
      // Schedule-X 的全天区间含末日
      end: item.event.allDay
        ? dateOf(item.occurrenceEndAt - 1, item.event.timezone)
        : zoned(item.occurrenceEndAt),
    }
  }))
}, { immediate: true })
</script>

<template>
  <div class="calendar">
    <div class="toolbar">
      <button type="button" class="pill" @click="goToday">今天</button>
      <div class="stepper">
        <button type="button" aria-label="上一段" @click="shift(-1)">
          <ChevronLeft :size="16" aria-hidden="true" />
        </button>
        <button type="button" aria-label="下一段" @click="shift(1)">
          <ChevronRight :size="16" aria-hidden="true" />
        </button>
      </div>
      <div class="heading">
        <DateField :model-value="anchor.toString()" :timezone="timezone" @update:model-value="onPickDate">
          {{ heading }}
        </DateField>
      </div>
      <div class="views" role="group" aria-label="视图">
        <button
          v-for="item in (['month', 'week', 'day'] as CalendarView[])"
          :key="item"
          type="button"
          :aria-pressed="view === item"
          @click="setView(item)"
        >
          {{ VIEW_LABELS[item] }}
        </button>
      </div>
    </div>

    <div class="grid">
      <ScheduleXCalendar :calendar-app="calendar" />
    </div>
  </div>
</template>

<style scoped>
.calendar {
  display: flex;
  flex-direction: column;
  block-size: 100%;
  min-block-size: 0;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  padding: var(--unself-space-3) var(--unself-space-4);
  border-block-end: 1px solid var(--unself-color-border);
}

.pill,
.stepper button {
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  cursor: pointer;
  transition: background-color var(--unself-duration-fast) var(--unself-ease-out);
}

.pill { padding: var(--unself-space-1) var(--unself-space-3); }
.pill:hover { background: var(--unself-color-surface-hover); }

.stepper { display: flex; gap: var(--unself-space-1); }

.stepper button {
  display: grid;
  place-items: center;
  inline-size: 30px;
  block-size: 30px;
  color: var(--unself-color-text-secondary);
  border-color: transparent;
}

.stepper button:hover {
  color: var(--unself-color-text);
  background: var(--unself-color-surface-hover);
}

.heading {
  position: relative;
  display: flex;
  align-items: center;
  margin-inline-start: var(--unself-space-2);
  font-size: var(--unself-font-size-lg);
  font-weight: 600;
  color: var(--unself-color-text);
  font-variant-numeric: tabular-nums;
}

.views {
  display: flex;
  gap: 2px;
  margin-inline-start: auto;
  padding: 2px;
  background: var(--unself-color-bg);
  border-radius: var(--unself-radius-md);
}

.views button {
  font: inherit;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-sm);
  padding: var(--unself-space-1) var(--unself-space-3);
  cursor: pointer;
  transition: color var(--unself-duration-fast) var(--unself-ease-out),
    background-color var(--unself-duration-fast) var(--unself-ease-out);
}

.views button:hover { color: var(--unself-color-text); }

.views button[aria-pressed='true'] {
  color: var(--unself-color-primary);
  background: var(--unself-color-surface);
  box-shadow: var(--unself-shadow-card);
}

.grid {
  flex: 1;
  min-block-size: 0;
  /* Schedule-X 调色板接平台令牌：模块不自定义颜色 */
  --sx-color-primary: var(--unself-color-primary);
  --sx-color-on-primary: var(--unself-color-surface);
  --sx-color-primary-container: var(--unself-color-primary-soft);
  --sx-color-on-primary-container: var(--unself-color-text);
  --sx-color-surface: var(--unself-color-surface);
  --sx-color-surface-container: var(--unself-color-bg);
  --sx-color-surface-container-low: var(--unself-color-surface-hover);
  --sx-color-surface-container-high: var(--unself-color-surface-active);
  --sx-color-background: var(--unself-color-surface);
  --sx-color-on-background: var(--unself-color-text);
  --sx-color-surface-dim: var(--unself-color-border);
  --sx-color-on-surface: var(--unself-color-text);
  --sx-color-outline: var(--unself-color-border);
  --sx-color-outline-variant: var(--unself-color-border);
}

.grid :deep(.sx-vue-calendar-wrapper) { block-size: 100%; }
.grid :deep(.sx__calendar) { block-size: 100%; }
/* 自带工具条由上面那排替代 */
.grid :deep(.sx__calendar-header) { display: none; }

.grid :deep(.sx__month-grid-day) { border-color: var(--unself-color-border); }
.grid :deep(.sx__month-grid-day.is-leading-or-trailing) { background: var(--unself-color-bg); }
.grid :deep(.sx__month-grid-day.is-leading-or-trailing .sx__month-grid-day__header-date) {
  color: var(--unself-color-text-tertiary);
}

/* 日期数字靠左上、小一号：格子留给日程，数字只是坐标 */
.grid :deep(.sx__month-grid-day__header) {
  flex-direction: row;
  align-items: center;
  justify-content: flex-start;
  gap: var(--unself-space-1);
  padding: var(--unself-space-1) var(--unself-space-2) 0;
}

.grid :deep(.sx__month-grid-day__header-day-name) {
  order: 2;
  font-size: var(--unself-font-size-2xs);
  color: var(--unself-color-text-tertiary);
}

.grid :deep(.sx__month-grid-day__header-date) {
  display: grid;
  place-items: center;
  inline-size: 24px;
  block-size: 24px;
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text);
}

.grid :deep(.sx__month-grid-day__header-date.sx__is-today) {
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  border-radius: var(--unself-radius-full);
  font-weight: 600;
}

.grid :deep(.sx__month-grid-day.is-selected) { background: var(--unself-color-surface-hover); }
.grid :deep(.sx__event) {
  font-size: var(--unself-font-size-xs);
  border: 0;
  border-radius: var(--unself-radius-sm);
  padding-inline: var(--unself-space-1);
}

/* 待同意：虚线边框标出还没接，文字保持 AA 对比度 */
.grid :deep(.sx__event.is-pending) { border: 1px dashed var(--unself-color-text-secondary); }

/* 划线：标题加删除线，颜色由 struck 那套配色退一档 */
.grid :deep(.sx__event.is-struck .sx__time-grid-event-title),
.grid :deep(.sx__event.is-struck .sx__date-grid-event-text) {
  text-decoration: line-through;
}

/* 月视图事件没有内层 title，划线落在事件本体与时间上 */
.grid :deep(.sx__month-grid-event.is-struck),
.grid :deep(.sx__month-grid-event.is-struck .sx__month-grid-event-time) {
  text-decoration: line-through;
}

.grid :deep(.sx__month-grid-day.sx__saturday),
.grid :deep(.sx__month-grid-day.sx__sunday) { background: var(--unself-color-bg); }

.grid :deep(.sx__month-grid-day.is-leading-or-trailing.sx__saturday),
.grid :deep(.sx__month-grid-day.is-leading-or-trailing.sx__sunday) {
  background: var(--unself-color-surface-active);
}
.grid :deep(.sx__week-grid__date--is-today .sx__week-grid__date-number) {
  display: grid;
  place-items: center;
  inline-size: 26px;
  block-size: 26px;
  margin-inline: auto;
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  border-radius: var(--unself-radius-full);
  font-weight: 600;
}

.grid :deep(.sx__time-grid-day--is-today) { background: var(--unself-color-surface-hover); }

.grid :deep(.sx__week-grid__date-number) {
  display: grid;
  place-items: center;
  inline-size: 26px;
  block-size: 26px;
  margin-inline: auto;
  font-size: var(--unself-font-size-sm);
}

.grid :deep(.sx__week-grid__date-name) {
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-secondary);
}

@media (max-width: 600px) {
  .toolbar { gap: var(--unself-space-1); padding: var(--unself-space-2); }
  .heading { font-size: var(--unself-font-size-base); }
  .views button { padding: var(--unself-space-1) var(--unself-space-2); }

  /* 窄屏：格子不设最小宽度，星期名让位给数字，日期靠左占满 */
  .grid :deep(.sx__month-grid-day) { min-inline-size: 0; }
  .grid :deep(.sx__month-grid-day__header-day-name) { display: none; }
  .grid :deep(.sx__month-grid-day__header) { padding: var(--unself-space-1); }
  .grid :deep(.sx__month-grid-day__header-date) { inline-size: 20px; block-size: 20px; }
}

@media (prefers-reduced-motion: reduce) {
  .pill, .stepper button, .views button { transition: none; }
}
</style>
