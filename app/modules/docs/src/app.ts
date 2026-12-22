// SPDX-License-Identifier: AGPL-3.0-only
/**
 * docs 模块的 Hono 装配（issue #358）。
 *
 * 本文件只做三件事：
 * 1. **认证**：每个端点先过 `requireAuth`——401 / 503 语义在这里锁死；
 * 2. **路由登记**：按 `routes.ts` 的表格挂载，方法/路径写错测试就红；
 * 3. **结果翻译**：业务体（documents.ts）返回「结果」，这里翻成状态码 + 响应体。
 *
 * 业务体不碰 Hono，所以能脱离 HTTP 直接验；状态码与错误码的对应只在 errors.ts 出现一次。
 * 公钥来源：env 显式值优先，否则反连建连下发（T0）；供应器返回 null 时请求回 503。
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { D1Like } from './d1';
import { requireAuth, type TokenVerifierSource } from './auth/bearer';
import {
  createCommentAction,
  createDocumentAction,
  deleteCommentAction,
  deleteDocumentAction,
  getDocumentAction,
  listCommentsAction,
  listDocumentsAction,
  listMembersAction,
  removeMemberAction,
  saveDocumentAction,
  searchUsersAction,
  setAccessAction,
  setMemberAction,
} from './documents';
import { ERROR_STATUS, errorBody, versionConflict, type ErrorCode } from './errors';
import { touchCoreProfile } from './repo/documents';
import { DOCS_ROUTES } from './routes';

export interface CreateDocsAppOptions {
  /** 验签器供应器；返回 `null` = 本进程还没有 core 公钥（T0 下发未到位），请求一律 503。 */
  verifierSource: TokenVerifierSource;
  /** 文档库（node:sqlite 适配器；结构兼容真实 D1Database）。 */
  db: D1Like;
}

type Handler = (c: Context, userId: string) => Promise<Response>;

/** 业务体失败 → 错误响应。code → 状态码只查 errors.ts 的表。 */
function failWith(c: Context, code: ErrorCode): Response {
  return c.json(errorBody(code), ERROR_STATUS[code] as ContentfulStatusCode);
}

/** 请求体解析：不是 JSON（或没有体）时给 null，由业务体回 400，不在装配层抛错。 */
async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/**
 * 全部端点的业务体，键 = `方法 路径`，与 routes.ts 的表格逐条对应——表里多一行而这里没有，
 * 装配时当场抛错，不会挂出一个认证通过却什么都不做的端点。
 */
function buildActions(db: D1Like): Record<string, Handler> {
  return {
    'POST /api/docs': async (c, userId) => {
      const result = await createDocumentAction(db, userId, await readJsonBody(c));
      if (!result.ok) {
        if ('conflict' in result) return c.json(errorBody(result.code), 409);
        return failWith(c, result.code);
      }
      return c.json(result.document, result.created ? 201 : 200);
    },
    'GET /api/docs': async (c, userId) => {
      const result = await listDocumentsAction(db, userId, new URL(c.req.url).searchParams);
      return c.json(result.page);
    },
    'GET /api/docs/:id': async (c, userId) => {
      const result = await getDocumentAction(db, c.req.param('id') ?? '', userId);
      return result.ok ? c.json(result.document) : failWith(c, result.code);
    },
    'PUT /api/docs/:id': async (c, userId) => {
      const result = await saveDocumentAction(db, c.req.param('id') ?? '', userId, await readJsonBody(c));
      if (result.ok) return c.json(result.document);
      if (!result.ok && 'current' in result) {
        const status = ERROR_STATUS[result.code] as ContentfulStatusCode;
        return c.json(versionConflict(result.current), status);
      }
      return failWith(c, result.code);
    },
    'DELETE /api/docs/:id': async (c, userId) => {
      const result = await deleteDocumentAction(db, c.req.param('id') ?? '', userId);
      return result.ok ? c.body(null, 204) : failWith(c, result.code);
    },
    'GET /api/users': async (c) => {
      const result = await searchUsersAction(db, new URL(c.req.url).searchParams);
      return c.json({ users: result.users });
    },
    'GET /api/docs/:id/comments': async (c, userId) => {
      const result = await listCommentsAction(db, c.req.param('id') ?? '', userId);
      return result.ok ? c.json({ items: result.items }) : failWith(c, result.code);
    },
    'POST /api/docs/:id/comments': async (c, userId) => {
      const result = await createCommentAction(
        db,
        c.req.param('id') ?? '',
        userId,
        await readJsonBody(c),
      );
      return result.ok ? c.json(result.comment, 201) : failWith(c, result.code);
    },
    'DELETE /api/docs/:id/comments/:cid': async (c, userId) => {
      const result = await deleteCommentAction(
        db,
        c.req.param('id') ?? '',
        c.req.param('cid') ?? '',
        userId,
      );
      return result.ok ? c.json({ ok: true }) : failWith(c, result.code);
    },
    'GET /api/docs/:id/members': async (c, userId) => {
      const result = await listMembersAction(db, c.req.param('id') ?? '', userId);
      return result.ok ? c.json(result.members) : failWith(c, result.code);
    },
    'PUT /api/docs/:id/members/:userId': async (c, userId) => {
      const result = await setMemberAction(
        db,
        c.req.param('id') ?? '',
        c.req.param('userId') ?? '',
        userId,
        await readJsonBody(c),
      );
      return result.ok ? c.json(result.member) : failWith(c, result.code);
    },
    'DELETE /api/docs/:id/members/:userId': async (c, userId) => {
      const result = await removeMemberAction(
        db,
        c.req.param('id') ?? '',
        c.req.param('userId') ?? '',
        userId,
      );
      return result.ok ? c.json({ ok: true, removed: result.removed }) : failWith(c, result.code);
    },
    'PUT /api/docs/:id/access': async (c, userId) => {
      const result = await setAccessAction(
        db,
        c.req.param('id') ?? '',
        userId,
        await readJsonBody(c),
      );
      return result.ok ? c.json(result.document) : failWith(c, result.code);
    },
  };
}

/** 装配 docs 应用（纯装配，不建连接、不跑迁移、不碰 env）。 */
export function createDocsApp(options: CreateDocsAppOptions): Hono {
  const app = new Hono();
  const actions = buildActions(options.db);

  for (const route of DOCS_ROUTES) {
    const action = actions[`${route.method} ${route.path}`];
    if (action === undefined) throw new Error(`路由表有 ${route.method} ${route.path}，但没有对应的业务体`);
    app.on(route.method, route.path, async (c) => {
      const auth = await requireAuth({ authorization: c.req.header('authorization'), verifierSource: options.verifierSource });
      if (!auth.ok) return c.json(auth.body, auth.status as ContentfulStatusCode);
      // 目录同步不阻塞业务：即使写目录失败也照常处理请求。
      try {
        await touchCoreProfile(options.db, {
          userId: auth.claims.sub,
          displayName: auth.claims.name ?? null,
          avatarUrl: auth.claims.avatar_url ?? null,
          profileRevision: auth.claims.profile_revision ?? 0,
        });
      } catch {
        // 目录是辅助面，失败只影响用户搜索可见性
      }
      return action(c, auth.claims.sub);
    });
  }

  return app;
}
