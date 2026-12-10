// SPDX-License-Identifier: AGPL-3.0-only
/**
 * SQLite / PostgreSQL 公共子集（#422）：chat 的 SQL 一份同时跑在 D1（SQLite）与 PG 上，
 * 靠这里收口三件引擎各写各的事——时间戳、JSON 数组成员判断、唯一冲突识别。
 *
 * 三条口径：
 *
 * 1. **时间戳由应用侧写入**：`sqlNow()` 产出 SQLite `CURRENT_TIMESTAMP` 的同一格式
 *    （UTC、`YYYY-MM-DD HH:MM:SS`）。两边都是文本列，字符串序 = 时间序，比较与排序不改语义；
 *    PG 的 `CURRENT_TIMESTAMP` 是 timestamptz，灌进文本列会带时区尾巴，与 SQLite 格式混排即失真，
 *    所以业务 SQL 里不再出现 `CURRENT_TIMESTAMP` / `datetime('now', ?)`，一律绑定本函数的值。
 * 2. **JSON 数组成员判断走文本定界**：`mention_user_ids` 是 `JSON.stringify(number[])`（无空格）。
 *    `json_each` 只有 SQLite 有，换成「掐掉方括号、两侧补逗号、LIKE 匹配 `,id,`」——
 *    `[1,23]` 不会命中 `2`，两种引擎都支持 `||` / `replace` / `LIKE`。
 * 3. **唯一约束冲突按码识别**：SQLite 报 `UNIQUE constraint failed`，PG 报
 *    `duplicate key value violates unique constraint`（SQLSTATE 23505）。只认大写 `UNIQUE`
 *    的旧写法在 PG 上会漏判，冲突兜底路径（幂等重放）随之失效。
 */

/** SQLite `CURRENT_TIMESTAMP` 的格式：UTC、秒精度、空格分隔。 */
const SQL_TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/;

/**
 * 时间戳文本（UTC、`YYYY-MM-DD HH:MM:SS`）= SQLite `CURRENT_TIMESTAMP` 同格式。
 * `value` 接受毫秒数 / Date / 已带时间的字符串；认不出按当前时刻。
 */
export function sqlNow(value = Date.now()) {
	const text = String(value ?? '');
	const matched = SQL_TIMESTAMP_PATTERN.exec(text);
	if (matched) {
		return `${matched[1]} ${matched[2]}`;
	}
	const date = value instanceof Date ? value : new Date(typeof value === 'string' ? Date.parse(value) : Number(value));
	const safe = Number.isFinite(date?.getTime?.()) ? date : new Date();
	return safe.toISOString().replace('T', ' ').slice(0, 19);
}

/** 当前时刻偏移 `deltaMs` 毫秒后的时间戳文本（替代 `datetime('now', '±N unit')`）。 */
export function sqlNowShift(deltaMs) {
	return sqlNow(Date.now() + Number(deltaMs || 0));
}

/**
 * 把时间戳文本（ISO `2026-08-20T10:05:00.000Z` 或 SQLite `2026-08-20 10:05:00`）规整成
 * 可比较的键 `2026-08-20T10:05:00`（与 `timestampKeySql` 同形）；认不出按当前时刻。
 */
export function sqlTimestampKey(value = Date.now()) {
	return sqlNow(value).replace(' ', 'T');
}

/**
 * 「JSON 数字数组包含某个 id」的公共写法（一个绑定参数 = 要查的 id）。
 * 例：`WHERE ${jsonIntArrayContains('m.mention_user_ids')}` + `.bind(userId)`。
 * 列值为 NULL 视作空数组（对齐 `json_each(COALESCE(col, '[]'))`）。
 *
 * 绑定值两侧都过一遍 `CAST(CAST(? AS INTEGER) AS TEXT)`：驱动对「数字」的绑定类型
 * 各家不同（node:sqlite 把 JS number 一律当 REAL 绑，`1` → `'1.0'`，直接拼进 LIKE 模式
 * 就永远匹配不上），先按整数再转文本，值侧才与 `JSON.stringify(number[])` 的列侧同形。
 * 传数字或 `String(id)` 都得到同一个模式；`CAST` 是两边都有的标准文法。
 */
export function jsonIntArrayContains(columnSql) {
	return `(',' || replace(replace(COALESCE(${columnSql}, '[]'), '[', ''), ']', '') || ',') LIKE ('%,' || CAST(CAST(? AS INTEGER) AS TEXT) || ',%')`;
}

/**
 * 时间列的规整比较键：空格换成 `T` 后取秒精度，ISO 与 SQLite 两种存量格式都落成同一个键，
 * 等价于 SQLite `datetime(col)` 的秒精度语义（`datetime()` 本身没有 PG 对应物）。
 */
export function timestampKeySql(columnSql) {
	return `substr(replace(${columnSql}, ' ', 'T'), 1, 19)`;
}

/** 唯一约束冲突（SQLite `UNIQUE constraint failed` / PG SQLSTATE 23505）。 */
export function isUniqueViolation(error) {
	if (!error) return false;
	const code = String(error.code ?? error.errno ?? '');
	if (code === '23505' || code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
		return true;
	}
	return /unique constraint|duplicate key|unique violation/i.test(String(error.message ?? error));
}
