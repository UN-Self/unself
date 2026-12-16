// SPDX-License-Identifier: AGPL-3.0-only
/** UField 类型（纯 ts）。 */
export interface FieldProps {
  /** 字段标签。 */
  label?: string
  /** 稳定提示行（有错误文案时被错误覆盖，但占位保留不跳动）。 */
  hint?: string
  /** 字符串错误信息或 true（仅标记有错）；错误文案优先于 hint。 */
  error?: string | boolean
  /** 关联控件 id（label 的 for）。 */
  for?: string
  /** 必填星标（仅视觉标记，控件自身仍需 required）。 */
  required?: boolean
  /** 预留一行错误位，校验时不挤动布局。 */
  reserveLine?: boolean
}
