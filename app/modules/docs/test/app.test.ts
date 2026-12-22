// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';

import { createDocsApp } from '../src/app';
import { DOCS_ROUTES } from '../src/routes';

import { claims } from './claims';
import { createDocsDb } from './d1-memory';

const AUTHORIZED = { authorization: 'Bearer x.y.z' };

/** 把模板路径换成可请求的具体路径（`:id` → `doc-1`）。 */
function concrete(path: string): string {
  return path.replace(':id', 'doc-1');
}

/** 认证为 `userId` 的应用 + 内存库；用完关库。传 `db` = 与别的用户共用同一个库。 */
function asUser(
  userId: string,
  verify: 'ok' | 'null' | 'throw' = 'ok',
  db: ReturnType<typeof createDocsDb> = createDocsDb(),
) {
  const app = createDocsApp({
    db: db.d1,
    verifierSource:
      verify === 'null'
        ? () => null
        : () => async () => {
            if (verify === 'throw') throw new Error('boom');
            return claims({ sub: userId });
          },
  });
  return { app, db };
}

function json(method: 'POST' | 'PUT', body: unknown): RequestInit {
  return { method, headers: AUTHORIZED, body: JSON.stringify(body) };
}

/**
 * 路由表锁死（#358 §6）：方法和路径写错是最容易「测试全绿但前端 405」的一类事故，
 * 所以表格与真实装配各验一遍——表格防契约漂移，装配防漏挂。
 */
describe('路由表', () => {
  it('就是契约端点表，顺序与动作一致', () => {
    expect(DOCS_ROUTES.map((route) => `${route.method} ${route.path} ${route.action}`)).toEqual([
      'POST /api/docs write',
      'GET /api/docs read',
      'GET /api/docs/:id read',
      'PUT /api/docs/:id write',
      'DELETE /api/docs/:id delete',
      'GET /api/users read',
      'GET /api/docs/:id/comments read',
      'POST /api/docs/:id/comments read',
      'DELETE /api/docs/:id/comments/:cid read',
      'GET /api/docs/:id/members read',
      'PUT /api/docs/:id/members/:userId write',
      'DELETE /api/docs/:id/members/:userId write',
      'PUT /api/docs/:id/access write',
    ]);
  });
});

describe('装配后行为', () => {
  it('每条路由都真的挂上了（无 token 时逐条 401，不是 404）', async () => {
    const { app, db } = asUser('user-1');
    try {
      for (const route of DOCS_ROUTES) {
        const res = await app.request(concrete(route.path), { method: route.method });
        expect(res.status, `${route.method} ${route.path}`).toBe(401);
        expect(await res.json()).toEqual({ error: 'missing_bearer_token' });
      }
    } finally {
      db.close();
    }
  });

  it('认证通过后走真实业务体：新建 201、详情 200、保存 200、过期 409、删除 204、之后 404', async () => {
    const { app, db } = asUser('user-1');
    try {
      const list = await app.request('/api/docs', { headers: AUTHORIZED });
      expect(await list.json()).toEqual({ items: [], hasMore: false });

      const created = await app.request('/api/docs', json('POST', { title: '第一篇', content: 'v1' }));
      expect(created.status).toBe(201);
      const document = (await created.json()) as { id: string };
      expect(document).toMatchObject({ title: '第一篇', ownerId: 'user-1', version: 1, role: 'owner' });

      const detail = await app.request(`/api/docs/${document.id}`, { headers: AUTHORIZED });
      expect(detail.status).toBe(200);
      expect(await detail.json()).toEqual(document);

      const saved = await app.request(
        `/api/docs/${document.id}`,
        json('PUT', { title: '第一篇', content: 'v2', baseVersion: 1 }),
      );
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ content: 'v2', version: 2, role: 'owner' });

      // 窗口 B 手里还是 baseVersion=1：409，体里带服务端当前行
      const stale = await app.request(`/api/docs/${document.id}`, json('PUT', { content: 'v3', baseVersion: 1 }));
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: 'version_conflict', current: { content: 'v2', version: 2 } });

      const paged = await app.request('/api/docs', { headers: AUTHORIZED });
      expect(await paged.json()).toMatchObject({ items: [{ id: document.id, role: 'owner' }], hasMore: false });

      const removed = await app.request(`/api/docs/${document.id}`, { method: 'DELETE', headers: AUTHORIZED });
      expect(removed.status).toBe(204);

      const gone = await app.request(`/api/docs/${document.id}`, { headers: AUTHORIZED });
      expect(gone.status).toBe(404);
      expect(await gone.json()).toEqual({ error: 'not_found' });
    } finally {
      db.close();
    }
  });

  it('请求体不合法 → 400 invalid_request', async () => {
    const { app, db } = asUser('user-1');
    try {
      const badJson = await app.request('/api/docs', { ...json('POST', {}), body: '{' });
      expect(badJson.status).toBe(400);

      // 标题 >200 字符、正文 >1MB、类型不符
      const oversized = [
        { title: 1 },
        { title: 'x'.repeat(201) },
        { title: 'ok', content: 'x'.repeat(1024 * 1024 + 1) },
      ];
      for (const body of oversized) {
        expect((await app.request('/api/docs', json('POST', body))).status).toBe(400);
      }
      // baseVersion 非正整数，或 title / content 一个都没给
      for (const body of [{ baseVersion: 0 }, { baseVersion: 1.5 }, { baseVersion: 1 }]) {
        expect((await app.request('/api/docs/doc-1', json('PUT', body))).status).toBe(400);
      }
      // 缺 title、非对象体（字符串 / null）、空体都按 invalid_request 挡下
      for (const body of [{}, 'str', null, undefined]) {
        const res = await app.request('/api/docs', json('POST', body));
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      expect(await (await app.request('/api/docs', json('POST', { title: 1 }))).json()).toEqual({
        error: 'invalid_request',
      });
    } finally {
      db.close();
    }
  });

  it('裁决：成员角色不够 403；非成员按 access 裁决；不存在的仍 404', async () => {
    // 三个用户共用同一个库：库由最外层关一次
    const db = createDocsDb();
    const owner = asUser('owner', 'ok', db);
    const { id } = (await (await owner.app.request('/api/docs', json('POST', { title: 't' }))).json()) as {
      id: string;
    };
    db.run("INSERT INTO docs_document_members (doc_id, user_id, role) VALUES (?, 'viewer', 'viewer')", id);
    try {
      const viewer = asUser('viewer', 'ok', db);
      const read = await viewer.app.request(`/api/docs/${id}`, { headers: AUTHORIZED });
      expect(await read.json()).toMatchObject({ id, role: 'viewer' });

      const write = await viewer.app.request(`/api/docs/${id}`, json('PUT', { content: 'x', baseVersion: 1 }));
      expect(write.status).toBe(403);
      expect(await write.json()).toEqual({ error: 'forbidden' });

      const remove = await viewer.app.request(`/api/docs/${id}`, { method: 'DELETE', headers: AUTHORIZED });
      expect(remove.status).toBe(403);

      const stranger = asUser('stranger', 'ok', db);
      // private：非成员一律 404（不是 403，存在性不外泄）
      const foreign = await stranger.app.request(`/api/docs/${id}`, { headers: AUTHORIZED });
      expect(foreign.status).toBe(404);
      const foreignWrite = await stranger.app.request(
        `/api/docs/${id}`,
        json('PUT', { content: 'x', baseVersion: 1 }),
      );
      expect(foreignWrite.status).toBe(404);
      const foreignRemove = await stranger.app.request(`/api/docs/${id}`, {
        method: 'DELETE',
        headers: AUTHORIZED,
      });
      expect(foreignRemove.status).toBe(404);

      // read_all：非成员可读（viewer），不可写 / 删
      db.run("UPDATE docs_documents SET access = 'read_all' WHERE id = ?", id);
      const readAll = await stranger.app.request(`/api/docs/${id}`, { headers: AUTHORIZED });
      expect(readAll.status).toBe(200);
      expect(await readAll.json()).toMatchObject({ id, role: 'viewer' });
      expect((await stranger.app.request(`/api/docs/${id}`, json('PUT', { content: 'x', baseVersion: 1 }))).status).toBe(
        403,
      );

      // edit_all：非成员可读可写（editor），不可删
      db.run("UPDATE docs_documents SET access = 'edit_all' WHERE id = ?", id);
      const editAll = await stranger.app.request(`/api/docs/${id}`, { headers: AUTHORIZED });
      expect(await editAll.json()).toMatchObject({ id, role: 'editor' });
      const editWrite = await stranger.app.request(
        `/api/docs/${id}`,
        json('PUT', { content: 'by stranger', baseVersion: 1 }),
      );
      expect(editWrite.status).toBe(200);
      expect(await editWrite.json()).toMatchObject({ content: 'by stranger', version: 2, role: 'editor' });
      expect((await stranger.app.request(`/api/docs/${id}`, { method: 'DELETE', headers: AUTHORIZED })).status).toBe(
        403,
      );

      // 不存在的文档仍 404
      const missing = await stranger.app.request('/api/docs/d_missing', { headers: AUTHORIZED });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: 'not_found' });
    } finally {
      db.close();
    }
  });

  it('装配时没拿到公钥：有令牌 → 503，没令牌 → 401（身份先于配置）', async () => {
    const { app, db } = asUser('user-1', 'null');
    try {
      const withToken = await app.request('/api/docs', { headers: AUTHORIZED });
      expect(withToken.status).toBe(503);
      expect(await withToken.json()).toEqual({ error: 'jwks_unavailable' });

      const withoutToken = await app.request('/api/docs');
      expect(withoutToken.status).toBe(401);
    } finally {
      db.close();
    }
  });

  it('未登记的路径 / 未登记的方法一律 404（不落进任何 handler）', async () => {
    const { app, db } = asUser('user-1');
    try {
      const unknownPath = await app.request('/api/docs/doc-1/unknown', { headers: AUTHORIZED });
      expect(unknownPath.status).toBe(404);

      const wrongMethod = await app.request('/api/docs', { method: 'PATCH', headers: AUTHORIZED });
      expect(wrongMethod.status).toBe(404);

      const postOnId = await app.request('/api/docs/doc-1', { method: 'POST', headers: AUTHORIZED });
      expect(postOnId.status).toBe(404);
    } finally {
      db.close();
    }
  });

  it('verify 抛错时是 401 token_invalid（端到端，不经 requireAuth 单测）', async () => {
    const { app, db } = asUser('user-1', 'throw');
    try {
      const res = await app.request('/api/docs', { headers: AUTHORIZED });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'token_invalid' });
    } finally {
      db.close();
    }
  });
});

describe('评论', () => {
  it('viewer 能发能读；作者删自己的、owner 删他人的；删除后列表保留占位', async () => {
    const db = createDocsDb();
    const owner = asUser('owner', 'ok', db);
    const { id } = (await (
      await owner.app.request('/api/docs', json('POST', { title: 't' }))
    ).json()) as { id: string };
    db.run("INSERT INTO docs_document_members (doc_id, user_id, role) VALUES (?, 'viewer', 'viewer')", id);
    db.run("INSERT INTO docs_document_members (doc_id, user_id, role) VALUES (?, 'reader', 'editor')", id);
    try {
      const viewer = asUser('viewer', 'ok', db);
      const created = await viewer.app.request(`/api/docs/${id}/comments`, json('POST', { body: '  第一 条  ' }));
      expect(created.status).toBe(201);
      const comment = (await created.json()) as { id: string; body: string };
      expect(comment).toMatchObject({ authorId: 'viewer', body: '第一 条', deletedAt: null });

      const listed = await viewer.app.request(`/api/docs/${id}/comments`, { headers: AUTHORIZED });
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({ items: [{ id: comment.id, body: '第一 条' }] });

      // 空 / 超长 → 400
      expect((await viewer.app.request(`/api/docs/${id}/comments`, json('POST', { body: '   ' }))).status).toBe(400);
      expect(
        (await viewer.app.request(`/api/docs/${id}/comments`, json('POST', { body: 'x'.repeat(4001) }))).status,
      ).toBe(400);

      // 非作者非 owner 的 reader（可读）删他人评论 → 403
      const reader = asUser('reader', 'ok', db);
      const forbidden = await reader.app.request(`/api/docs/${id}/comments/${comment.id}`, {
        method: 'DELETE',
        headers: AUTHORIZED,
      });
      expect(forbidden.status).toBe(403);

      // 作者删自己的 → 200，列表仍保留软删占位
      const selfDelete = await viewer.app.request(`/api/docs/${id}/comments/${comment.id}`, {
        method: 'DELETE',
        headers: AUTHORIZED,
      });
      expect(selfDelete.status).toBe(200);
      const after = await owner.app.request(`/api/docs/${id}/comments`, { headers: AUTHORIZED });
      expect(await after.json()).toMatchObject({
        items: [{ id: comment.id, body: '', deletedAt: expect.any(String) }],
      });

      // owner 删他人的评论 → 200
      const second = (await (
        await viewer.app.request(`/api/docs/${id}/comments`, json('POST', { body: '第二条' }))
      ).json()) as { id: string };
      const ownerDelete = await owner.app.request(`/api/docs/${id}/comments/${second.id}`, {
        method: 'DELETE',
        headers: AUTHORIZED,
      });
      expect(ownerDelete.status).toBe(200);
    } finally {
      db.close();
    }
  });
});

describe('成员与文档级共享', () => {
  async function setup() {
    const db = createDocsDb();
    const owner = asUser('owner', 'ok', db);
    const { id } = (await (
      await owner.app.request('/api/docs', json('POST', { title: 't' }))
    ).json()) as { id: string };
    db.run("INSERT INTO docs_document_members (doc_id, user_id, role) VALUES (?, 'viewer', 'viewer')", id);
    return { db, owner, id, viewer: asUser('viewer', 'ok', db) };
  }

  it('成员仅 owner 可管：非 owner 403；owner 加/改/删；加自己 400；非法角色 400', async () => {
    const { db, owner, id, viewer } = await setup();
    try {
      for (const [method, path, body] of [
        ['GET', `/api/docs/${id}/members`, undefined],
        ['PUT', `/api/docs/${id}/members/u2`, { role: 'editor' }],
        ['DELETE', `/api/docs/${id}/members/u2`, undefined],
      ] as const) {
        const res = await viewer.app.request(path, {
          method,
          headers: AUTHORIZED,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect(res.status, `${method} ${path}`).toBe(403);
      }

      const added = await owner.app.request(`/api/docs/${id}/members/u2`, json('PUT', { role: 'editor' }));
      expect(added.status).toBe(200);
      expect(await added.json()).toEqual({ userId: 'u2', role: 'editor' });

      const updated = await owner.app.request(`/api/docs/${id}/members/u2`, json('PUT', { role: 'viewer' }));
      expect(updated.status).toBe(200);
      expect(await updated.json()).toEqual({ userId: 'u2', role: 'viewer' });

      const members = await owner.app.request(`/api/docs/${id}/members`, { headers: AUTHORIZED });
      expect(await members.json()).toEqual([
        { userId: 'u2', role: 'viewer' },
        { userId: 'viewer', role: 'viewer' },
      ]);

      const self = await owner.app.request(`/api/docs/${id}/members/owner`, json('PUT', { role: 'editor' }));
      expect(self.status).toBe(400);

      const badRole = await owner.app.request(`/api/docs/${id}/members/u3`, json('PUT', { role: 'owner' }));
      expect(badRole.status).toBe(400);

      const removed = await owner.app.request(`/api/docs/${id}/members/u2`, {
        method: 'DELETE',
        headers: AUTHORIZED,
      });
      expect(removed.status).toBe(200);
      const removedAgain = await owner.app.request(`/api/docs/${id}/members/u2`, {
        method: 'DELETE',
        headers: AUTHORIZED,
      });
      expect(removedAgain.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it('access 仅 owner 可改：非 owner 403；三档可设；非法值 400', async () => {
    const { db, owner, id, viewer } = await setup();
    try {
      const forbidden = await viewer.app.request(`/api/docs/${id}/access`, json('PUT', { access: 'read_all' }));
      expect(forbidden.status).toBe(403);

      for (const access of ['private', 'read_all', 'edit_all']) {
        const res = await owner.app.request(`/api/docs/${id}/access`, json('PUT', { access }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ id, access });
      }

      const invalid = await owner.app.request(`/api/docs/${id}/access`, json('PUT', { access: 'public' }));
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: 'invalid_request' });
    } finally {
      db.close();
    }
  });
});

describe('目录与幂等新建', () => {
  it('目录：任意已认证用户可搜，只回目录字段；未认证 401', async () => {
    const db = createDocsDb();
    const appWithProfile = (sub: string) =>
      createDocsApp({
        db: db.d1,
        verifierSource: () => async () =>
          claims({ sub, name: sub === 'u1' ? '张三' : '李四', avatar_url: 'a', profile_revision: 1 }),
      });
    try {
      const first = appWithProfile('u1');
      const second = appWithProfile('u2');
      await first.request('/api/docs', { headers: AUTHORIZED });
      await second.request('/api/docs', { headers: AUTHORIZED });

      const res = await second.request('/api/users?q=张&limit=20', { headers: AUTHORIZED });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        users: [{ userId: 'u1', displayName: '张三', avatarUrl: 'a' }],
      });

      const unauth = await second.request('/api/users');
      expect(unauth.status).toBe(401);
    } finally {
      db.close();
    }
  });

  it('幂等新建：新 id 201、同 id 同 owner 200 不覆盖、同 id 不同 owner 409、坏 id 400', async () => {
    const db = createDocsDb();
    const owner = asUser('owner', 'ok', db);
    const other = asUser('other', 'ok', db);
    const id = '11111111-2222-4333-8444-555555555555';
    try {
      const created = await owner.app.request('/api/docs', json('POST', { id, title: '原题', content: 'v1' }));
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ id, title: '原题', content: 'v1', version: 1 });

      const retried = await owner.app.request('/api/docs', json('POST', { id, title: '新题', content: 'v2' }));
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({ id, title: '原题', content: 'v1', version: 1 });

      const conflict = await other.app.request('/api/docs', json('POST', { id, title: '抢', content: 'x' }));
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: 'invalid_request' });

      const badId = await owner.app.request('/api/docs', json('POST', { id: 'not-a-uuid', title: 't' }));
      expect(badId.status).toBe(400);
      expect(await badId.json()).toEqual({ error: 'invalid_request' });
    } finally {
      db.close();
    }
  });
});
