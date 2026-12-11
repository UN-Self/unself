// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 库内文本时间戳（SQLite / PostgreSQL 交集）：'YYYY-MM-DD HH:MM:SS'（UTC，秒粒度），
 * 与建表默认 `datetime('now')` 落库形状同形，两方言都按 TEXT 存取、按字典序比较。
 *
 * 为什么在 JS 侧算：`datetime('now', '+N days')` 的修饰符是 SQLite 专有语法，
 * PostgreSQL 没有同名函数（生产 PG 后端直接报错 500）。带偏移的到期时间一律
 * 由 JS 算成文本再作为普通 ? 绑定；`datetime('now')`（无参）仍留在 SQL 里，
 * 由翻译层负责两方言改写，不在本工具范围内。
 */

/** 一小时毫秒数（激活令牌按小时计限期）。 */
export const MS_PER_HOUR = 3_600_000;

/** 一天毫秒数（邀请链接按天计限期）。 */
export const MS_PER_DAY = 86_400_000;

/** 当前时刻 + offsetMs 的库内文本时间戳（秒截断，与列内存量同形）。 */
export function utcTimestampAfter(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString().slice(0, 19).replace('T', ' ');
}
