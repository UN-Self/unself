// SPDX-License-Identifier: GPL-3.0-only
// Source: aozorae/Edgechat@29978c221ee3ae641ce0b9b97851656c00714a5d worker/src/data/dm-queries.js（GPL-3.0-only，裁剪版）
import { publicFileUrl } from "../utils.js";
import { messagePreview } from './message-preview.js';
import { userAvatarUrl } from "../profile-avatar.js";
import { projectIdentity } from "./users.js";
import { jsonIntArrayContains } from "../sql-compat.js";

function mapUserDm(row) {
	const otherUsername = row.other_username;
	return {
		id: Number(row.id),
		kind: "dm",
		name: row.dm_key,
		lastMessageAt: row.last_message_at || null,
		unreadCount: Number(row.unread_count || 0),
		mentionUnreadCount: Number(row.attention_unread_count || 0),
		otherUser: {
			id: Number(row.other_user_id),
			username: otherUsername,
			displayName: row.other_display_name,
			avatarUrl: userAvatarUrl(row.other_core_avatar_url, row.other_avatar_key),
			// #透传：与群成员同一套投影规则（登录名/工作邮箱），私聊资料卡才有邮箱可显示。
			...projectIdentity({
				username: otherUsername,
				core_login_name: row.other_core_login_name,
				core_identity_source: row.other_core_identity_source,
				core_email: row.other_core_email,
			}),
		},
		isBlockedByMe: Boolean(row.blocked_by_me),
	};
}

function mapAdminDm(row) {
	return {
		id: Number(row.id),
		name: row.dm_key,
		participants: row.participants,
		createdAt: row.created_at,
		messageCount: Number(row.message_count),
	};
}

export async function listUserDms(db, userId, env) {
	const normalizedUserId = Number(userId);
	const { results } = await db
		.prepare(
			`SELECT
			   c.id, c.dm_key,
			   latest.created_at AS last_message_at,
			   latest.id AS last_message_id, latest.content AS last_message_content,
			   latest.sender_id AS last_message_sender_id, latest.sender_kind AS last_message_sender_kind,
			   latest.source AS last_message_source, latest.external_sender_id AS last_message_external_sender_id,
			   latest.attachment_key AS last_message_attachment_key,
			   latest.attachment_name AS last_message_attachment_name,
			   latest.attachment_kind AS last_message_attachment_kind,
			   other.id AS other_user_id,
			   other.username AS other_username,
			   other.display_name AS other_display_name,
			   other.avatar_key AS other_avatar_key,
			   other.core_avatar_url AS other_core_avatar_url,
			   other.core_login_name AS other_core_login_name,
			   other.core_identity_source AS other_core_identity_source,
			   other.core_email AS other_core_email,
			   EXISTS(SELECT 1 FROM user_blocks ub WHERE ub.blocker_id = ? AND ub.blocked_id = other.id) AS blocked_by_me,
				   (SELECT COUNT(*) FROM messages m
				    WHERE m.channel_id = c.id AND m.deleted_at IS NULL
				      AND (m.sender_id IS NULL OR m.sender_id != ?)
					      AND m.id > COALESCE((SELECT mr.last_read_message_id FROM message_reads mr WHERE mr.channel_id = c.id AND mr.user_id = ?), 0)) AS unread_count,
					   (SELECT COUNT(*) FROM messages m
					    WHERE m.channel_id = c.id AND m.deleted_at IS NULL
					      AND (m.sender_id IS NULL OR m.sender_id != ?)
					      AND m.id > COALESCE((SELECT mr.last_read_message_id FROM message_reads mr WHERE mr.channel_id = c.id AND mr.user_id = ?), 0)
					      AND ${jsonIntArrayContains('m.mention_user_ids')}) AS attention_unread_count
			 FROM channels c
			 JOIN channel_members me ON me.channel_id = c.id AND me.user_id = ?
			 JOIN channel_members peer ON peer.channel_id = c.id AND peer.user_id != ?
			 JOIN users other ON other.id = peer.user_id
			 LEFT JOIN messages latest ON latest.id = (SELECT m.id FROM messages m WHERE m.channel_id = c.id AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 1)
			 WHERE c.kind = 'dm' AND c.deleted_at IS NULL AND other.deleted_at IS NULL
			 ORDER BY last_message_at DESC NULLS LAST, c.id DESC`,
			)
				.bind(
					normalizedUserId,
					normalizedUserId,
					normalizedUserId,
					normalizedUserId,
					normalizedUserId,
					normalizedUserId,
					normalizedUserId,
					normalizedUserId,
				)
		.all();
	return Promise.all(results.map(async (row) => ({ ...mapUserDm(row), lastMessagePreview: await messagePreview(env, row) })));
}

export async function listAdminDms(db) {
	const { results } = await db
		.prepare(
			`SELECT
			   c.id, c.dm_key, c.created_at,
			   (SELECT COUNT(*) FROM messages m WHERE m.channel_id = c.id AND m.deleted_at IS NULL) AS message_count
			 FROM channels c
			 WHERE c.kind = 'dm' AND c.deleted_at IS NULL
			 ORDER BY c.created_at DESC`,
		)
		.all();
	// 参与者名字拼接（原 SQL 的 GROUP_CONCAT，PG 无同名函数）：一条 IN 查询按成员 id 升序，应用侧 join。
	// 空 DM（成员全删档）保持原来的 NULL 语义，前端口径不变。
	if (results.length) {
		const channelIds = results.map((row) => Number(row.id));
		const { results: memberRows } = await db
			.prepare(
				`SELECT cm.channel_id, u.display_name
				 FROM channel_members cm
				 JOIN users u ON u.id = cm.user_id
				 WHERE cm.channel_id IN (${channelIds.map(() => '?').join(', ')})
				   AND u.deleted_at IS NULL
				 ORDER BY cm.channel_id ASC, u.id ASC`,
			)
			.bind(...channelIds)
			.all();
		const namesByChannel = new Map();
		for (const row of memberRows) {
			const key = Number(row.channel_id);
			const names = namesByChannel.get(key) ?? [];
			names.push(String(row.display_name ?? ''));
			namesByChannel.set(key, names);
		}
		for (const row of results) {
			const names = namesByChannel.get(Number(row.id));
			row.participants = names && names.length ? names.join(' / ') : null;
		}
	}
	return results.map(mapAdminDm);
}
