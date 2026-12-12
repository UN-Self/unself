// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import { requireAuth, type AppEnv } from '../auth';
import {
  findEvent,
  findLatestActorName,
  insertChange,
  insertEvent,
  softDeleteEvent,
  updateEventConditional,
} from '../events/store';
import { validateCreate, validateDelete, validatePatch } from '../events/validate';
import { rowToEvent } from '../types';

/** PATCH 顺序固定：验 token → 查记录（软删 404）→ 校验 → 条件更新 → 写流水。任何登录成员都能改（团队单一日历，#363），改动一律落流水留痕。 */

/** 21 位 URL-safe id，字符集与接口文档的 nanoid 口径一致。 */
function newChangeId(): string {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
  const bytes = crypto.getRandomValues(new Uint8Array(21));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** 409 统一体：当前 event、version 与最近改动人，前端据此显示撞车人。 */
async function conflict(c: Context<AppEnv>, event: ReturnType<typeof rowToEvent>): Promise<Response> {
  const actorName = await findLatestActorName(c.env.DB, event.id);
  return c.json({ error: 'version_conflict', event, version: event.version, actorName }, 409);
}

/** 新建：验 token → 校验 → 落库（version=1）→ 写 created 流水 → 201 回完整日程。 */
export async function createEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'body_must_be_json' }, 400);
  }

  const result = validateCreate(raw);
  if (!result.ok) {
    return result.field === undefined
      ? c.json({ error: result.error }, 400)
      : c.json({ error: result.error, field: result.field }, 400);
  }

  const now = Date.now();
  const id = newChangeId();
  const row = {
    id,
    uid: `${id}@unself`,
    title: result.values.title,
    description: result.values.description,
    location: result.values.location,
    start_at: result.values.startAt,
    end_at: result.values.endAt,
    all_day: result.values.allDay ? 1 : 0,
    timezone: result.values.timezone,
    organizer_id: claims.sub,
    response_state: result.values.responseState,
    rrule: result.values.rrule,
    status: result.values.status,
    version: 1,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };

  await insertEvent(c.env.DB, row);

  // 流水独立写：失败不影响主表（同 PATCH 的取舍）
  try {
    await insertChange(
      c.env.DB,
      {
        id: newChangeId(),
        eventId: id,
        actorId: claims.sub,
        actorName: claims.name ?? claims.sub,
        fromVersion: 0,
        toVersion: 1,
        changedFields: ['created'],
      },
      now,
    );
  } catch {
    // 有意留空：下一次修改会写入新的记录
  }

  const created = await findEvent(c.env.DB, id);
  return c.json({ event: rowToEvent(created ?? (row as never)) }, 201);
}

/** 编辑：完整日程改完保存。见 validatePatch 的字段规则。 */
export async function patchEvent(c: Context<AppEnv>): Promise<Response> {  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');
  const id = c.req.param('id') ?? '';

  const row = await findEvent(c.env.DB, id);
  if (!row || row.deleted_at !== null) {
    return c.json({ error: 'not_found' }, 404);
  }

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'body_must_be_json' }, 400);
  }

  const result = validatePatch(raw, row);
  if (!result.ok) {
    return result.field === undefined
      ? c.json({ error: result.error }, 400)
      : c.json({ error: result.error, field: result.field }, 400);
  }

  const before = rowToEvent(row);

  // 无字段变化时不写库不写流水；但版本已过期必须报 409，否则前端会把旧视图当成保存成功。
  if (result.changedFields.length === 0) {
    if (result.patch.baseVersion !== row.version) {
      const latest = (await findEvent(c.env.DB, id)) ?? row;
      return await conflict(c, rowToEvent(latest));
    }
    return c.json({ event: before, version: before.version });
  }

  const now = Date.now();
  const changed = await updateEventConditional(
    c.env.DB,
    row.id,
    result.patch.baseVersion,
    result.columns,
    now,
  );

  if (changed === 0) {
    // 版本对不上或已被删除：重新查一次区分 404 与 409
    const latest = await findEvent(c.env.DB, id);
    if (!latest || latest.deleted_at !== null) {
      return c.json({ error: 'not_found' }, 404);
    }
    const event = rowToEvent(latest);
    return await conflict(c, event);
  }

  // 变更记录是独立 INSERT：写失败也不影响主表正确性，只少一条提示记录
  try {
    await insertChange(
      c.env.DB,
      {
        id: newChangeId(),
        eventId: row.id,
        actorId: claims.sub,
        actorName: claims.name ?? claims.sub,
        fromVersion: before.version,
        toVersion: before.version + 1,
        changedFields: result.changedFields,
      },
      now,
    );
  } catch {
    // 有意留空：下一次修改会写入新的记录
  }

  const updated = await findEvent(c.env.DB, id);
  const event = updated
    ? rowToEvent(updated)
    : { ...result.next, version: before.version + 1, updatedAt: now };
  return c.json({ event, version: event.version });
}

/**
 * DELETE 顺序与 PATCH 一致：验 token → 查记录（软删 404，不泄露存在性）→ 判组织者 → 校验 →
 * 条件软删 → 写流水。先判组织者再校验，否则非组织者能从 400 的差别探出请求体形状。
 */
export async function deleteEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const claims = c.get('claims');
  const id = c.req.param('id') ?? '';

  const row = await findEvent(c.env.DB, id);
  if (!row || row.deleted_at !== null) {
    return c.json({ error: 'not_found' }, 404);
  }
  if (row.organizer_id !== claims.sub) {
    return c.json({ error: 'forbidden' }, 403);
  }

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'body_must_be_json' }, 400);
  }

  const result = validateDelete(raw);
  if (!result.ok) {
    return result.field === undefined
      ? c.json({ error: result.error }, 400)
      : c.json({ error: result.error, field: result.field }, 400);
  }

  const now = Date.now();
  const changed = await softDeleteEvent(c.env.DB, row.id, result.baseVersion, now);

  if (changed === 0) {
    // 版本对不上或已被别人删掉：重新查一次区分 404 与 409
    const latest = await findEvent(c.env.DB, id);
    if (!latest || latest.deleted_at !== null) {
      return c.json({ error: 'not_found' }, 404);
    }
    return await conflict(c, rowToEvent(latest));
  }

  // 删除也要进变更流：别人的前端在下次进页面／切可见／保存／手动刷新时拉流才能看到这条已经消失
  try {
    await insertChange(
      c.env.DB,
      {
        id: newChangeId(),
        eventId: row.id,
        actorId: claims.sub,
        actorName: claims.name ?? claims.sub,
        fromVersion: row.version,
        toVersion: row.version + 1,
        changedFields: ['deleted'],
      },
      now,
    );
  } catch {
    // 有意留空：主表已删成功，少一条提示不影响正确性
  }

  return c.json({ ok: true, id: row.id, version: row.version + 1 });
}

/** 详情读接口：归模块自有，变更流只给 eventId，撞车对比要拿完整日程；软删一律 404，口径同 PATCH。 */
export async function getEvent(c: Context<AppEnv>): Promise<Response> {
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const id = c.req.param('id') ?? '';

  const row = await findEvent(c.env.DB, id);
  if (!row || row.deleted_at !== null) {
    return c.json({ error: 'not_found' }, 404);
  }
  return c.json({ event: rowToEvent(row) });
}
