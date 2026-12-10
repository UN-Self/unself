// SPDX-License-Identifier: GPL-3.0-only
// Source: aozorae/Edgechat@29978c221ee3ae641ce0b9b97851656c00714a5d worker/src/data/dm-provisioning.js（GPL-3.0-only，裁剪版）
export async function ensureDmChannel(db, actorId, targetUserId) {
	const dmKey = [Number(actorId), Number(targetUserId)]
		.sort((left, right) => left - right)
		.join(":");
	const existing = await db
		.prepare(
			`SELECT id, name, dm_key FROM channels
			 WHERE kind = 'dm' AND dm_key = ? AND deleted_at IS NULL LIMIT 1`,
		)
		.bind(dmKey)
		.all();
	if (existing.results[0]) {
		return existing.results[0];
	}

	// #422 双跑：自增主键回读走 RETURNING id（D1/SQLite 3.35+ 与 PG 同形）。
	const created = await db
		.prepare(
			`INSERT INTO channels (name, description, kind, dm_key, created_by)
			 VALUES (?, '', 'dm', ?, ?)
			 RETURNING id`,
		)
		.bind(dmKey, dmKey, Number(actorId))
		.all();
	const channelId = Number(created.results?.[0]?.id);
	await db.batch([
		db
			.prepare(
				`INSERT INTO channel_members (channel_id, user_id, role, invited_by)
				 VALUES (?, ?, 'member', ?)
				 ON CONFLICT DO NOTHING`,
			)
			.bind(channelId, Number(actorId), Number(actorId)),
		db
			.prepare(
				`INSERT INTO channel_members (channel_id, user_id, role, invited_by)
				 VALUES (?, ?, 'member', ?)
				 ON CONFLICT DO NOTHING`,
			)
			.bind(channelId, Number(targetUserId), Number(actorId)),
	]);
	return { id: channelId, name: dmKey, dm_key: dmKey };
}
