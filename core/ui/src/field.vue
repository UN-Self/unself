<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, useId } from 'vue'
import type { FieldProps } from './field-types'

/**
 * 字段容器基元：标签 + 任意控件插槽 + 稳定错误/提示行。
 * 与 UInput 的关系：UInput 是「label+input+错误行」的一体化输入基元；
 * UField 是容器，可放 UMotionSelect、手写 input、只读框等任意控件。
 * 类名与样式同 UInput 一族（.u-field-label / .u-field-hint / .u-field-error）。
 * 提示与错误同时存在时错误文案优先显示；hint 行保留固定高度占位不跳动。
 */
const props = withDefaults(defineProps<FieldProps>(), {
  label: undefined,
  hint: undefined,
  error: false,
  for: undefined,
  required: false,
  reserveLine: false,
})

// 稳定 id（SSR/客户端一致），供错误/提示元素使用
const fieldId = useId()

const errorMessage = computed(() => (typeof props.error === 'string' ? props.error : null))
const showHint = computed(() => props.hint !== undefined)
</script>

<template>
  <div class="u-field">
    <label v-if="label" :for="for" class="u-field-label">
      {{ label }}<span v-if="required" class="u-field-required" aria-hidden="true">*</span>
    </label>
    <slot />
    <div :class="reserveLine ? 'u-field-error-row-reserved' : 'u-field-error-row'">
      <p v-if="errorMessage" :id="`${fieldId}-error`" role="alert" class="u-field-error">
        {{ errorMessage }}
      </p>
    </div>
    <div v-if="showHint" class="u-field-hint-row">
      <p v-if="hint && !errorMessage" :id="`${fieldId}-hint`" class="u-field-hint">
        {{ hint }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.u-field {
  display: flex;
  flex-direction: column;
  gap: var(--unself-space-1);
}
.u-field-label {
  padding: 0 var(--unself-space-1);
  font-size: var(--unself-font-size-sm);
  font-weight: 500;
  color: var(--unself-color-text);
}
.u-field-required {
  margin-left: 2px;
  color: var(--unself-color-danger);
}
.u-field-error-row,
.u-field-error-row-reserved {
  min-height: 0;
}
.u-field-error-row-reserved {
  min-height: 16px;
}
.u-field-error {
  padding: 0 var(--unself-space-1);
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-danger);
}
/* 提示行固定高度：hint ↔ error 切换不挤动下方布局 */
.u-field-hint-row {
  min-height: 16px;
}
.u-field-hint {
  padding: 0 var(--unself-space-1);
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
}
</style>
