// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context } from 'hono';
import type { ModuleTokenClaims } from '@unself/contracts';
import { verifyModuleToken } from '@unself/sdk';

import { renderCalendarPage } from './page';

export interface Bindings {
  DB?: D1Database;
  MODULE_ID?: string;
  /** Core 公钥 JWKS 的 JSON 序列化（部署期注入，§5.2 B 方案：模块本地验签，零运行时网络）。 */
  CORE_JWKS_JSON?: string;
  /** Core issuer（可选校验；M0 以 aud 锁定为主）。 */
  CORE_ISSUER?: string;
  UNSELF_CORE_URL?: string;
}

const DEFAULT_MODULE_ID = 'calendar';

interface CalendarEvent {
  id: string;
  title: string;
  description?: string;
  location?: string;
  start_time: string;
  end_time: string;
  creator_id: string;
  created_at: string;
}

type AppEnvironment = {
  Bindings: Bindings;
  Variables: { claims: ModuleTokenClaims; db?: D1Database };
};

function moduleId(c: Context<AppEnvironment>): string {
  return c.env?.MODULE_ID || DEFAULT_MODULE_ID;
}

function dbFor(c: Context<AppEnvironment>): D1Database {
  const db = c.get('db');
  if (!db) throw new Error('database binding missing');
  return db;
}

const app = new Hono<AppEnvironment>();

app.use('*', async (c, next) => {
  const bindingName = `${moduleId(c).toUpperCase().replaceAll('-', '_')}_DB`;
  const bindings = (c.env ?? {}) as unknown as Record<string, D1Database | undefined>;
  const db = bindings.DB ?? bindings[bindingName];
  if (db) {
    c.set('db', db);
  } else if (c.req.path !== '/' && c.req.path !== '/api/health') {
    return c.json({ error: 'database binding missing' }, 503);
  }
  await next();
});

/** 模块页：月历 + 新增日程（本模块前端，见 src/page.ts）。
 *  页面 fetch/import 全用相对路径（不带前导 /）：同一路径制下模块同时挂载在
 *  /m/<id>/（部署）与开发期根路径，根相对路径只在后者成立——相对路径两处皆可（#14）。
 *  CSP（docs/modules.md §8「自托管的模块页必须带 frame-ancestors」）：反连态页面经 core
 *  /m/<id>/ 同源装载，'self' 即壳；直连跨域时壳 origin = core 地址（UNSELF_CORE_URL）。 */
app.get('/', (c) => {
  const coreUrl = (c.env?.UNSELF_CORE_URL ?? '').replace(/\/+$/, '');
  const ancestors = coreUrl ? `'self' ${coreUrl}` : "'self'";
  c.header('Content-Security-Policy', `frame-ancestors ${ancestors}`);
  return c.html(renderCalendarPage());
});

app.get('/api/health', (c) => c.get('db')
  ? c.json({ ok: true, service: 'module-calendar' })
  : c.json({ ok: false, error: 'database binding missing' }, 503));
app.post('/api/events', async (c) => {
  const authError = await requireAuth(c);
  if (authError) return authError;

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'invalid event data' }, 400);
  }

  try {
    const { title, description, location, start_time, end_time } = body as Record<string, unknown>;

    if (
      typeof title !== 'string' || !title.trim() ||
      typeof start_time !== 'string' ||
      typeof end_time !== 'string'
    ) {
      return c.json({ error: 'invalid event data' }, 400);
    }

    if (
      !Number.isFinite(Date.parse(start_time)) ||
      !Number.isFinite(Date.parse(end_time)) ||
      Date.parse(start_time) >= Date.parse(end_time)
    ) {
      return c.json({ error: 'invalid event time' }, 400);
    }

    const claims = c.get('claims');

    const event: CalendarEvent = {
      id: crypto.randomUUID(),
      title: title.trim(),
      description: typeof description === 'string' ? description : '',
      location: typeof location === 'string' ? location : '',
      start_time: new Date(start_time).toISOString(),
      end_time: new Date(end_time).toISOString(),
      creator_id: claims.sub,
      created_at: new Date().toISOString(),
    };

    await dbFor(c).prepare(
      `INSERT INTO calendar_events
        (id, title, description, location, start_time, end_time, creator_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      event.id,
      event.title,
      event.description ?? '',
      event.location ?? '',
      event.start_time,
      event.end_time,
      event.creator_id,
      event.created_at,
    ).run();

    return c.json({ event }, 201);
  } catch (error) {
    console.error('Calendar create event failed:', error instanceof Error ? error.message : String(error));
    return c.json({ error: 'failed to create event' }, 500);
  }
});

app.get('/api/events', async (c) => {
  const authError = await requireAuth(c);
  if (authError) return authError;

  try {
    const { results: events } = await dbFor(c).prepare(
      `SELECT id, title, description, location, start_time, end_time, creator_id, created_at
         FROM calendar_events
        ORDER BY start_time ASC, id ASC`,
    ).all<CalendarEvent>();
    return c.json({ events });
  } catch (error) {
    console.error(
      'Calendar get events failed:',
      error instanceof Error ? error.message : String(error),
    );
    return c.json({ error: 'failed to get events' }, 500);
  }
});

// SDK 静态文件（页面 import ./sdk/module-sdk.esm.js）：不在业务里兜底——node 宿主态由
// @unself/sdk/host 自供（serveSdkAssetsFrom，先于业务），CF 部署态由装配资产拦截；
// 资产缺失时宿主不认领、业务侧自然 404，不把「SDK 没打进产物」伪装成「平台没实现」。

/** 删除指定日历事件 */
app.delete('/api/events/:id', async (c) => {
  const authError = await requireAuth(c);
  if (authError) return authError;

  try {
    const id = c.req.param('id');

    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
      return c.json({ error: 'invalid event id' }, 400);
    }

    const result = await dbFor(c).prepare(
      'DELETE FROM calendar_events WHERE id = ?',
    ).bind(id).run();
    if (result.meta.changes === 0) {
      return c.json({ error: 'event not found' }, 404);
    }

    return c.json({ success: true, id });
  } catch (error) {
    console.error(
      'Calendar delete event failed:',
      error instanceof Error ? error.message : String(error),
    );
    return c.json({ error: 'failed to delete event' }, 500);
  }
});

/** 用请求内 Bearer 做一次性验签（全模块认证唯一收口：本地 JWKS，零运行时网络）。 */
async function requireAuth(
  c: Context<AppEnvironment>,
): Promise<Response | null> {
  const auth = c.req.header('authorization');
  if (!auth?.startsWith('Bearer ')) {
    return c.json({ error: 'missing bearer token', requestId: c.req.header('x-request-id') }, 401);
  }
  const coreJwksJson = c.env.CORE_JWKS_JSON;
  if (!coreJwksJson) {
    return c.json({ error: 'jwks not provisioned', requestId: c.req.header('x-request-id') }, 503);
  }
  try {
    const claims = await verifyModuleToken(auth.slice(7), {
      coreJwksJson,
      audience: moduleId(c),
    });
    if (c.env.CORE_ISSUER && claims.iss !== c.env.CORE_ISSUER) {
      return c.json({ error: 'token invalid or expired', requestId: c.req.header('x-request-id') }, 401);
    }
    c.set('claims', claims);
    return null;
  } catch (error) {
    console.error(
      'Calendar token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    return c.json({ error: 'token invalid or expired', requestId: c.req.header('x-request-id') }, 401);
  }
}

/** 生命周期骨架（§5.4 契约；M0 返回契约形状，全量实现随 M1 卸载剧本）。
 * 认证与 /api/events 同规（#45 遗留项②）：数据库缺绑定 503，验签不过 401。 */
app.get('/life/export', async (c) => {
  const authError = await requireAuth(c);
  if (authError) return authError;
  const { results: rows } = await dbFor(c).prepare(
    'SELECT id, title, description, location, start_time, end_time, creator_id, created_at FROM calendar_events ORDER BY created_at ASC',
  ).all<CalendarEvent>();
  return c.json({
    version: 1,
    moduleId: moduleId(c),
    exportedAt: new Date().toISOString(),
    tables: {
      calendar_events: { schemaVersion: 1, rows },
    },
    files: [],
  });
});

app.post('/life/purge', async (c) => {
  const authError = await requireAuth(c);
  if (authError) return authError;
  await dbFor(c).prepare('DELETE FROM calendar_events').run();
  return c.json({ ok: true });
});

export default app;
