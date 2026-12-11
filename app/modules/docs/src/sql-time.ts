// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 业务侧时间戳文本（docs/modules.md §11：两方言公共子集）。
 *
 * 时间函数与列默认值只有 sqlite 认（PostgreSQL 侧要写 `to_char(now() AT TIME ZONE 'UTC', …)`）；
 * 写路径一律由应用侧算好 UTC 文本再当参数绑定：`YYYY-MM-DD HH:MM:SS`，
 * 与两方言建表默认值同形状——文本列上的比较（列表按 updated_at 排序、软删判空）两边一致，
 * 也不会把 PG 会话时区混进列里。
 */
export function utcNowText(date: Date = new Date()): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}
