<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { X } from 'lucide-vue-next'
import { computed } from 'vue'
import type { CalendarEvent } from '../../../src/types'
import { FIELD_LABELS, draftDiff, displayValue, draftValue, type Draft } from '../lib/draft'

/**
 * 保存撞车：别人先改过同一条。逐字段摆出「我填的 / 对方改成」，由人来决定接受哪一边——
 * 不自动覆盖，也不自动丢弃，因为两边可能各自都有对方没有的改动。
 */
const props = defineProps<{
  latest: CalendarEvent
  actorName: string | null
  draft: Draft
  timezone: string
}>()
const emit = defineEmits<{ acceptTheirs: []; keepMine: []; close: [] }>()

const fields = computed(() => draftDiff(props.draft, props.latest, props.timezone))
const actor = computed(() => props.actorName ?? '其他人')
</script>

<template>
  <div class="scrim" @click.self="emit('close')">
    <div class="panel" role="dialog" aria-label="保存冲突">
      <button type="button" class="close" aria-label="关闭" @click="emit('close')">
        <X :size="18" aria-hidden="true" />
      </button>
      <h2 class="heading">{{ actor }} 在你编辑期间改过这条日程</h2>
      <p class="note">下面是两边不一样的字段。选一边应用，另一边的改动会丢。</p>

      <table v-if="fields.length" class="diff">
        <thead>
          <tr>
            <th scope="col">字段</th>
            <th scope="col">我填的</th>
            <th scope="col">{{ actor }}改成</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="field in fields" :key="field">
            <th scope="row">{{ FIELD_LABELS[field] ?? field }}</th>
            <td>{{ draftValue(draft, field, timezone) }}</td>
            <td>{{ displayValue(latest, field) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="note">两边内容一致，只是版本号错开了。</p>

      <div class="footer">
        <button type="button" class="ghost" @click="emit('acceptTheirs')">同意对方的</button>
        <button type="button" class="primary" @click="emit('keepMine')">保留我的</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.scrim {
  position: fixed;
  inset: 0;
  z-index: 11;
  display: grid;
  place-items: center;
  padding: var(--unself-space-4);
  background: var(--unself-color-scrim);
}

.panel {
  position: relative;
  inline-size: min(520px, 100%);
  padding: var(--unself-space-6);
  background: var(--unself-color-surface);
  border-radius: var(--unself-radius-lg);
  box-shadow: var(--unself-shadow-pop);
}

.close {
  position: absolute;
  inset-block-start: var(--unself-space-3);
  inset-inline-end: var(--unself-space-3);
  display: grid;
  place-items: center;
  inline-size: 28px;
  block-size: 28px;
  color: var(--unself-color-text-tertiary);
  background: transparent;
  border: 0;
  border-radius: var(--unself-radius-full);
  cursor: pointer;
}

.close:hover { background: var(--unself-color-surface-hover); }

.heading {
  margin: 0 var(--unself-space-8) var(--unself-space-2) 0;
  font-size: var(--unself-font-size-lg);
  font-weight: 600;
  color: var(--unself-color-text);
}

.note {
  margin: 0 0 var(--unself-space-3);
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
}

.diff {
  inline-size: 100%;
  border-collapse: collapse;
  font-size: var(--unself-font-size-sm);
}

.diff th,
.diff td {
  padding: var(--unself-space-2);
  text-align: start;
  border-block-end: 1px solid var(--unself-color-border);
  vertical-align: top;
}

.diff thead th {
  font-weight: 600;
  color: var(--unself-color-text-secondary);
  background: var(--unself-color-bg);
}

.diff tbody th {
  inline-size: 96px;
  font-weight: 500;
  color: var(--unself-color-text-secondary);
}

.diff td { color: var(--unself-color-text); overflow-wrap: anywhere; }

.footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--unself-space-2);
  margin-block-start: var(--unself-space-4);
}

button.ghost,
button.primary {
  font: inherit;
  font-size: var(--unself-font-size-sm);
  border-radius: var(--unself-radius-md);
  padding: var(--unself-space-2) var(--unself-space-4);
  cursor: pointer;
}

button.ghost {
  color: var(--unself-color-text);
  background: var(--unself-color-surface);
  border: 1px solid var(--unself-color-border);
}

button.ghost:hover { background: var(--unself-color-surface-hover); }

button.primary {
  color: var(--unself-color-surface);
  background: var(--unself-color-primary);
  border: 1px solid var(--unself-color-primary);
}

button.primary:hover { background: var(--unself-color-primary-hover); }
</style>
