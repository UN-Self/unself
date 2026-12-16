<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'

/**
 * 输入框基元：label + 错误行（稳定占位不跳动）+ 可选提示行 + 左侧前导插槽。
 * 移植 beUI input 的「稳定错误行 / 错误抖动」语义（§6.5 查找序）：
 * 抖动以 CSS keyframes 等价实现（时长走 `--unself-duration-shake` 令牌，#191），错误清除即复位。
 * 可选能力（不传时 DOM 结构与旧版一致）：
 * - hint：独立稳定提示行（不混进错误行）；有错误文案时错误优先显示，提示行保留固定高度占位不跳动；
 * - readonly：透传原生 readonly；
 * - multiline/rows：为真时渲染 textarea（沿用 .u-input，附加 .u-input-textarea）；
 * - leading 插槽：渲染在控件左侧，不传不渲染。
 */
export interface InputProps {
  modelValue?: string
  label?: string
  type?: 'text' | 'password' | 'url' | 'email'
  placeholder?: string
  required?: boolean
  autocomplete?: string
  disabled?: boolean
  /** 字符串错误信息或 true（仅红框）；错误出现触发抖动。 */
  error?: string | boolean
  /** 预留一行错误位，校验时不挤动布局。 */
  reserveErrorLine?: boolean
  name?: string
  /** 稳定提示行（独立于错误行；有错误文案时被错误覆盖，但占位保留）。 */
  hint?: string
  /** 透传原生 readonly。 */
  readonly?: boolean
  /** 为真时渲染 textarea 而不是 input。 */
  multiline?: boolean
  /** 多行时的原生 rows。 */
  rows?: number
}

const props = withDefaults(defineProps<InputProps>(), {
  modelValue: '',
  label: undefined,
  type: 'text',
  placeholder: undefined,
  required: false,
  autocomplete: undefined,
  disabled: false,
  error: false,
  reserveErrorLine: false,
  name: undefined,
  hint: undefined,
  readonly: false,
  multiline: false,
  rows: undefined,
})

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

// #83：useId 替代 Math.random——SSR/客户端 id 稳定、可读无随机（表单契约）
const inputId = useId()

// 错误抖动（beUI 语义）：错误从无到有的瞬间置 true 触发一次 u-shake，
// @animationend 复位；错误清除立即复位，保证下次错误仍能重新触发。
// （旧实现 shaking 恒为 false——无任何赋值时机，抖动画死变量的残留。）
const shaking = ref(false)

const hasError = computed(() => Boolean(props.error))
const errorMessage = computed(() => (typeof props.error === 'string' ? props.error : null))
// 错误文案优先于提示（hint 行仍占位不显示文字），aria-describedby 同步指向当前可见说明
const describedBy = computed(() => {
  if (errorMessage.value) return `${inputId}-error`
  if (props.hint) return `${inputId}-hint`
  return undefined
})

watch(hasError, (now, was) => {
  if (now && !was) shaking.value = true
  else if (!now) shaking.value = false
})

function onInput(event: Event) {
  emit('update:modelValue', (event.target as HTMLInputElement | HTMLTextAreaElement).value)
}
</script>

<template>
  <div class="u-field">
    <label v-if="label" :for="inputId" class="u-field-label">
      {{ label }}<span v-if="required" class="u-field-required" aria-hidden="true">*</span>
    </label>
    <template v-if="$slots.leading">
      <div class="u-input-with-leading">
        <span class="u-input-leading"><slot name="leading" /></span>
        <textarea
          v-if="multiline"
          :id="inputId"
          class="u-input"
          :class="{ 'u-input-error': hasError, 'u-input-shake': shaking, 'u-input-textarea': true }"
          :value="modelValue"
          :rows="rows"
          :placeholder="placeholder"
          :required="required"
          :autocomplete="autocomplete"
          :disabled="disabled"
          :name="name"
          :readonly="readonly || undefined"
          :aria-invalid="hasError || undefined"
          :aria-describedby="describedBy"
          @input="onInput"
          @animationend="shaking = false"
        />
        <input
          v-else
          :id="inputId"
          class="u-input"
          :class="{ 'u-input-error': hasError, 'u-input-shake': shaking }"
          :type="type"
          :value="modelValue"
          :placeholder="placeholder"
          :required="required"
          :autocomplete="autocomplete"
          :disabled="disabled"
          :name="name"
          :readonly="readonly || undefined"
          :aria-invalid="hasError || undefined"
          :aria-describedby="describedBy"
          @input="onInput"
          @animationend="shaking = false"
        >
      </div>
    </template>
    <textarea
      v-else-if="multiline"
      :id="inputId"
      class="u-input"
      :class="{ 'u-input-error': hasError, 'u-input-shake': shaking, 'u-input-textarea': true }"
      :value="modelValue"
      :rows="rows"
      :placeholder="placeholder"
      :required="required"
      :autocomplete="autocomplete"
      :disabled="disabled"
      :name="name"
      :readonly="readonly || undefined"
      :aria-invalid="hasError || undefined"
      :aria-describedby="describedBy"
      @input="onInput"
      @animationend="shaking = false"
    />
    <input
      v-else
      :id="inputId"
      class="u-input"
      :class="{ 'u-input-error': hasError, 'u-input-shake': shaking }"
      :type="type"
      :value="modelValue"
      :placeholder="placeholder"
      :required="required"
      :autocomplete="autocomplete"
      :disabled="disabled"
      :name="name"
      :readonly="readonly || undefined"
      :aria-invalid="hasError || undefined"
      :aria-describedby="describedBy"
      @input="onInput"
      @animationend="shaking = false"
    >
    <div :class="reserveErrorLine ? 'u-field-error-row-reserved' : 'u-field-error-row'">
      <p v-if="errorMessage" :id="`${inputId}-error`" role="alert" class="u-field-error">
        {{ errorMessage }}
      </p>
    </div>
    <div v-if="hint" class="u-field-hint-row">
      <p v-if="!errorMessage" :id="`${inputId}-hint`" class="u-field-hint">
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

.u-input {
  height: 40px;
  padding: 0 var(--unself-space-3);
  border: 1px solid var(--unself-color-border-strong);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-bg);
  color: var(--unself-color-text);
  font-size: var(--unself-font-size-base);
  transition:
    border-color var(--unself-duration-fast) var(--unself-ease-out),
    box-shadow var(--unself-duration-fast) var(--unself-ease-out);
}
.u-input::placeholder {
  color: var(--unself-color-text-tertiary);
}
.u-input:focus {
  outline: var(--unself-focus-ring);
  outline-offset: 2px;
  border-color: var(--unself-color-primary);
}

.u-input:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.u-input-error {
  border-color: var(--unself-color-danger);
}
/* 错误态只换颜色，环的形状仍出自同一令牌（#191 F4：一处定义） */
.u-input-error:focus {
  outline-color: var(--unself-color-danger);
  border-color: var(--unself-color-danger);
}

/* 多行输入：沿用同一皮肤，高度随内容伸展 */
.u-input-textarea {
  height: auto;
  min-height: 80px;
  padding-top: var(--unself-space-2);
  padding-bottom: var(--unself-space-2);
  resize: vertical;
}

/* 前导插槽：不传插槽时该包装不渲染，基线 DOM 不变 */
.u-input-with-leading {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
}
.u-input-leading {
  display: inline-flex;
  flex: none;
  align-items: center;
  color: var(--unself-color-text-tertiary);
}
.u-input-with-leading .u-input {
  flex: 1;
  min-width: 0;
}

/* input 错误抖动：时长走令牌（#191），位移序列照抄 beUI */
.u-input-shake {
  animation: u-shake var(--unself-duration-shake) var(--unself-ease-out);
}
/* 降低动效偏好：抖动退化（无位移变化即无动效，保留瞬时状态切换） */
@media (prefers-reduced-motion: reduce) {
  .u-input-shake {
    animation: none;
  }
}
@keyframes u-shake {
  0% { transform: translateX(0); }
  16% { transform: translateX(-6px); }
  33% { transform: translateX(6px); }
  50% { transform: translateX(-4px); }
  66% { transform: translateX(4px); }
  83% { transform: translateX(-2px); }
  100% { transform: translateX(0); }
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
