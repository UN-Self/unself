// SPDX-License-Identifier: GPL-3.0-only
// #220 增补（unself 集成层）：逐条已读回执数据面（flows.md 链路 2 落地）。
// 与 message_reads（上游频道级未读游标）并存不互改；幂等锚点=PRIMARY KEY(message_id, user_id)。
import { activeUserSql } from "../user-status.js";
import { sqlNow } from "../sql-compat.js";

/** 单条语句的消息 id 上限：留出 user/时间/频道等固定参数，整句仍低于 D1 的 100 参数上限。 */
const MAX_RECEIPT_IDS_PER_STATEMENT = 90;

/**
 * 批量落已读回执（幂等）：INSERT OR IGNORE + 批内去重（同批重复 messageId 只算一次）。
 * 先按「消息确属该频道且未删除」过滤（跨房上报=零写入），再逐条幂等落行。
 * #229 服务端兜底：发件人自读直接跳过（决策 #52「发件人恒已读、不计入分母」的强制，
 * 客户端 myUserId 失效时口径也不失真）。
 * 回 newlyRead = 本批真实新增的 {messageId, readAt}——重放=空数组，DO 据此决定是否广播。
 */
export async function recordReadReceipts(db, { channelId, userId, messageIds }) {
	const uniqueIds = [...new Set((Array.isArray(messageIds) ? messageIds : [])
		.map((id) => Number(id))
		.filter((id) => Number.isInteger(id) && id > 0))];
	if (uniqueIds.length === 0) {
		return [];
	}

	// 主键定位请求中的消息；每条语句原子过滤权限范围、自读和重复回执，
	// RETURNING 只返回新插入行，重放不广播。
	// #422 双跑：`json_each` 只有 SQLite 有，改成显式 IN 占位符（按上限分批，绑定参数总数不超限）。
	const newlyRead = [];
	const readAt = sqlNow();
	for (let start = 0; start < uniqueIds.length; start += MAX_RECEIPT_IDS_PER_STATEMENT) {
		const batch = uniqueIds.slice(start, start + MAX_RECEIPT_IDS_PER_STATEMENT);
		const placeholders = batch.map(() => '?').join(', ');
		const { results } = await db.prepare(
			`INSERT INTO read_receipts (message_id, user_id, read_at)
			 SELECT id, ?, ? FROM messages
			 WHERE id IN (${placeholders})
			   AND channel_id = ? AND deleted_at IS NULL
			   AND (sender_id IS NULL OR sender_id != ?)
			 ON CONFLICT DO NOTHING
			 RETURNING message_id, read_at`,
		).bind(Number(userId), readAt, ...batch, Number(channelId), Number(userId)).all();
		newlyRead.push(...results);
	}
	return newlyRead.map((row) => ({ messageId: Number(row.message_id), readAt: String(row.read_at || '') }));
}

/**
 * 回执补拉（GET /api/messages 富化）：每页一条回执 IN 查询，不 N+1。
 * 成员可见性口径同原游标查询：当前成员 ∧ 未删 ∧ active，且入房时间不晚于消息创建。
 * readAt 取 read_receipts.read_at（首次落库时间，重放不改写）。
 * 回 Map<messageId, {count, readBy:[{userId, username, displayName, readAt}]}>。
 */
export async function listReadReceipts(db, messageIds) {
	const ids = [...new Set((Array.isArray(messageIds) ? messageIds : [])
		.map((id) => Number(id))
		.filter((id) => Number.isInteger(id) && id > 0))];
	const byMessage = new Map();
	if (ids.length === 0) {
		return byMessage;
	}

	const placeholders = ids.map(() => '?').join(', ');
	const { results } = await db
		.prepare(
			`SELECT rr.message_id, rr.user_id, rr.read_at,
			        u.username, u.display_name
			 FROM read_receipts rr
			 JOIN messages m ON m.id = rr.message_id
			 JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.user_id = rr.user_id
			 JOIN users u ON u.id = rr.user_id
			 WHERE rr.message_id IN (${placeholders})
			   AND u.deleted_at IS NULL
			   AND ${activeUserSql('u')}
			   AND cm.joined_at <= m.created_at
			   AND (m.sender_id IS NULL OR rr.user_id != m.sender_id)
			 ORDER BY rr.read_at ASC, rr.user_id ASC`,
		)
		.bind(...ids)
		.all();
	for (const row of results) {
		const messageId = Number(row.message_id);
		let entry = byMessage.get(messageId);
		if (!entry) {
			entry = { count: 0, readBy: [] };
			byMessage.set(messageId, entry);
		}
		entry.count += 1;
		entry.readBy.push({
			userId: Number(row.user_id),
			username: String(row.username || ''),
			displayName: String(row.display_name || ''),
			readAt: String(row.read_at || ''),
		});
	}
	return byMessage;
}

/**
 * 可达收件人基数（口径同 listRoomMemberIds）：成员 ∧ 未删 ∧ active（访客/停用不计）。
 * 发件人「恒已读不计分母」由调用方按每条消息自行扣减（一页一次查询）。
 */
export async function countReachableRecipients(db, channelId) {
	const { results } = await db
		.prepare(
			`SELECT COUNT(*) AS recipient_count
			 FROM channel_members cm
			 JOIN users u ON u.id = cm.user_id
			 WHERE cm.channel_id = ?
			   AND u.deleted_at IS NULL
			   AND ${activeUserSql('u')}`,
		)
		.bind(Number(channelId))
		.all();
	return Number(results[0]?.recipient_count || 0);
}
