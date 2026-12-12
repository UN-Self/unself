// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import { requireAuth, type AppEnv } from '../auth';
import { isFeedTokenValid, replaceFeedToken, revokeFeedToken, userIdFromFeedToken } from '../feed/tokens';
import { listFeedEvents } from '../feed/events';
import { FeedDataError, serializeFeed } from '../feed/serialize';

/** 前缀含 /api/：装配态模块 wrapper 把非 /api/ 的 GET 全交给静态资产层（review #1 形态），
 *  /feed/… 会被 ASSETS 404 吞掉；挂 /api/feed/… 才能进 worker。 */
export const FEED_PATH_PREFIX = 'api/feed';

export async function createFeedToken(c: Context<AppEnv>): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  const token = await replaceFeedToken(c.env.DB, c.get('claims').sub);
  // 相对于模块根地址，外部地址由注册表确定，不能由请求 Host 推导。
  return c.json({ feedPath: `${FEED_PATH_PREFIX}/${token}.ics` });
}

export async function deleteFeedToken(c: Context<AppEnv>): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  const blocked = await requireAuth(c);
  if (blocked) return blocked;
  await revokeFeedToken(c.env.DB, c.get('claims').sub);
  return c.json({ ok: true });
}

export async function getFeed(c: Context<AppEnv>): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  const filename = c.req.param('filename') ?? '';
  if (!filename.endsWith('.ics')) return c.notFound();
  const token = filename.slice(0, -4);
  if (!await isFeedTokenValid(c.env.DB, token)) return c.notFound();
  const userId = await userIdFromFeedToken(c.env.DB, token);
  if (!userId) return c.notFound();
  // 逐条隔离（review 附加项）：一条坏数据只跳过那一条（warn 留痕），不再整份 500。
  // 序列化仍整份跑一遍：单条预检通过但拼装层（如时区块）出错时照常 500。
  const rows = (await listFeedEvents(c.env.DB, userId)).map((row) =>
    // 划线态（删除/取消/被替换）对外一律是「已取消」：第三方日历据此把它划掉
    row.deleted_at !== null || row.status === 'replaced' || row.status === 'cancelled'
      ? { ...row, status: 'cancelled' }
      : row,
  );
  const good: typeof rows = [];
  for (const row of rows) {
    try {
      serializeFeed([row]);
      good.push(row);
    } catch (error) {
      if (!(error instanceof FeedDataError)) throw error;
      console.warn(`feed: skip invalid event ${row.id}: ${error.message}`);
    }
  }
  try {
    const body = serializeFeed(good);
    c.header('Content-Type', 'text/calendar; charset=utf-8');
    return c.body(body);
  } catch (error) {
    if (error instanceof FeedDataError) return c.json({ error: error.message }, 500);
    throw error;
  }
}
