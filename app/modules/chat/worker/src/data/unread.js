// SPDX-License-Identifier: GPL-3.0-only
// Source: aozorae/Edgechat@29978c221ee3ae641ce0b9b97851656c00714a5d worker/src/data/unread.js（GPL-3.0-only，裁剪版）
import { activeUserSql } from "../user-status.js";
import { jsonIntArrayContains, sqlNow } from "../sql-compat.js";

async function resolveReadableMessageId(db, channelId, messageId = null) {
	const filters = ["channel_id = ?", "deleted_at IS NULL"];
	const binds = [Number(channelId)];
	if (messageId !== null && messageId !== undefined) {
		filters.push("id <= ?");
		binds.push(Number(messageId));
	}
	const { results } = await db
		.prepare(`SELECT COALESCE(MAX(id), 0) AS message_id FROM messages WHERE ${filters.join(" AND ")}`)
		.bind(...binds)
		.all();
	return Number(results[0]?.message_id || 0);
}

export async function markRoomRead(db, { channelId, userId, messageId = null }) {
	const lastReadMessageId = await resolveReadableMessageId(db, channelId, messageId);
	await db
		.prepare(
			`INSERT INTO message_reads (channel_id, user_id, last_read_message_id, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(channel_id, user_id) DO UPDATE
			 SET last_read_message_id = excluded.last_read_message_id,
			     updated_at = excluded.updated_at
			 WHERE excluded.last_read_message_id > message_reads.last_read_message_id`,
		)
		.bind(Number(channelId), Number(userId), lastReadMessageId, sqlNow())
		.run();
	return lastReadMessageId;
}

/**
 * 将某个会话的已读位置单调推进到 messageId。
 * 这是已读状态的唯一写模型：每个 (channel,user) 只保留一行，重复推进不产生写入。
 */
export async function advanceRoomReadCursor(db, { channelId, userId, messageId }) {
	const lastReadMessageId = await resolveReadableMessageId(db, channelId, messageId);
	const result = await db
		.prepare(
			`INSERT INTO message_reads (channel_id, user_id, last_read_message_id, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(channel_id, user_id) DO UPDATE
			 SET last_read_message_id = excluded.last_read_message_id,
			     updated_at = excluded.updated_at
			 WHERE excluded.last_read_message_id > message_reads.last_read_message_id`,
		)
		.bind(Number(channelId), Number(userId), lastReadMessageId, sqlNow())
		.run();
	return { lastReadMessageId, changed: Number(result.meta?.changes || 0) > 0 };
}

export async function countUnreadMessages(db, { channelId, userId }) {
	const { results } = await db
		.prepare(
				`SELECT COUNT(*) AS unread_count FROM messages m
				 WHERE m.channel_id = ? AND m.deleted_at IS NULL
				   AND (m.sender_id IS NULL OR m.sender_id != ?)
			   AND m.id > COALESCE((SELECT mr.last_read_message_id FROM message_reads mr
			                            WHERE mr.channel_id = ? AND mr.user_id = ?), 0)`,
		)
		.bind(Number(channelId), Number(userId), Number(channelId), Number(userId))
		.all();
	return Number(results[0]?.unread_count || 0);
}

/** 未读的 @我 条数（[有人@我]，契约 4.1）：只认 mention_user_ids，引用回复本身不计数。 */
export async function countUnreadAttention(db, { channelId, userId }) {
	const { results } = await db
		.prepare(
				`SELECT COUNT(*) AS unread_count
				 FROM messages m
				 WHERE m.channel_id = ?
				   AND m.deleted_at IS NULL
				   AND m.id > COALESCE((SELECT mr.last_read_message_id
				                            FROM message_reads mr
				                            WHERE mr.channel_id = ? AND mr.user_id = ?), 0)
				   AND (m.sender_id IS NULL OR m.sender_id != ?)
				   AND ${jsonIntArrayContains("m.mention_user_ids")}`,
			)
			.bind(
				Number(channelId),
				Number(channelId),
				Number(userId),
				Number(userId),
				Number(userId),
			)
			.all();
	return Number(results[0]?.unread_count || 0);
}

/**
 * @all 未读（契约 docs/requirements.md 4.1）：只数 mention_all=1 的未读非本人消息。
 * 独立于 countUnreadAttention——@all 只点亮 [@全体成员]，不并入 [有人@我]。
 */
export async function countUnreadMentionAll(db, { channelId, userId }) {
	const { results } = await db
		.prepare(
				`SELECT COUNT(*) AS unread_count FROM messages m
				 WHERE m.channel_id = ? AND m.deleted_at IS NULL AND m.mention_all = 1
				   AND (m.sender_id IS NULL OR m.sender_id != ?)
				   AND m.id > COALESCE((SELECT mr.last_read_message_id FROM message_reads mr
				                            WHERE mr.channel_id = ? AND mr.user_id = ?), 0)`,
		)
		.bind(Number(channelId), Number(userId), Number(channelId), Number(userId))
		.all();
	return Number(results[0]?.unread_count || 0);
}

export async function listRoomMemberIds(db, channelId) {
	const { results } = await db
		.prepare(
			`SELECT cm.user_id
			 FROM channel_members cm
			 JOIN users u ON u.id = cm.user_id
			 WHERE cm.channel_id = ?
			   AND u.deleted_at IS NULL
			   AND ${activeUserSql("u")}`,
		)
		.bind(Number(channelId))
		.all();
	return results
		.map((row) => Number(row.user_id))
		.filter((userId) => Number.isFinite(userId));
}
