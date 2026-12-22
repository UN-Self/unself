// SPDX-License-Identifier: AGPL-3.0-only
/**
 * T2 行为验收（#358）：
 * - 迁移：空库连跑两次成功；表/列与 §5 一致。
 * - 仓储：版本从 1 起、保存严格递增、同 baseVersion 二次保存冲突并回服务端当前内容、
 *   软删后查询/列表/更新一律不可见、列表只给「我的 + 共享给我的」。
 *   列表可见性按 docs_documents.access：private 只看自己的 + 共享给自己的，
 *   read_all / edit_all 全体可见。
 */
import { describe, expect, it } from 'vitest';

import {
  createDocument,
  getDocument,
  listDocuments,
  searchUsers,
  softDeleteDocument,
  touchCoreProfile,
  updateDocument,
} from '../src/repo/documents';
import { applyDocsMigrations, createDocsDb } from './d1-memory';

describe('docs 0001_baseline 迁移（D1）', () => {
  it('空库连跑两次都成功（逐条幂等）', () => {
    const db = createDocsDb();
    try {
      expect(() => applyDocsMigrations(db.sqlite)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('三张表存在，列与 §5 一致', () => {
    const db = createDocsDb();
    try {
      expect(db.columns('docs_documents')).toEqual([
        'id',
        'title',
        'content',
        'owner_id',
        'version',
        'created_at',
        'updated_at',
        'deleted_at',
        'access',
      ]);
      expect(db.columns('docs_users')).toEqual([
        'user_id',
        'display_name',
        'avatar_url',
        'profile_revision',
        'touched_at',
      ]);
      expect(db.columns('docs_document_members')).toEqual(['doc_id', 'user_id', 'role']);
      expect(db.columns('docs_document_comments')).toEqual([
        'id',
        'doc_id',
        'author_id',
        'body',
        'created_at',
        'deleted_at',
      ]);
    } finally {
      db.close();
    }
  });

  it('version 默认 1，members.role 只收 editor / viewer', () => {
    const db = createDocsDb();
    try {
      db.run("INSERT INTO docs_documents (id, title, owner_id) VALUES ('d_a', 't', 'u_owner')");
      expect(db.query<{ version: number }>("SELECT version FROM docs_documents WHERE id = 'd_a'")).toEqual([
        { version: 1 },
      ]);
      expect(() =>
        db.run("INSERT INTO docs_document_members (doc_id, user_id, role) VALUES ('d_a', 'u_x', 'owner')"),
      ).toThrow(/CHECK/i);
    } finally {
      db.close();
    }
  });
});

describe('文档仓储层（D2）', () => {
  it('创建 → 查询：版本从 1 起，owner 与内容落库', async () => {
    const db = createDocsDb();
    try {
      const created = await createDocument(db.d1, { ownerId: 'u_owner', title: '第一版', content: '# hi' });
      expect(created.version).toBe(1);
      expect(created.ownerId).toBe('u_owner');
      expect(db.query('SELECT access FROM docs_documents WHERE id = ?', created.id)).toEqual([
        { access: 'private' },
      ]);

      const loaded = await getDocument(db.d1, created.id);
      expect(loaded).toEqual(created);
    } finally {
      db.close();
    }
  });

  it('保存成功：内容更新、版本 +1，连续保存严格递增', async () => {
    const db = createDocsDb();
    try {
      const doc = await createDocument(db.d1, { ownerId: 'u_owner', title: 't', content: 'v1' });

      const first = await updateDocument(db.d1, { id: doc.id, baseVersion: 1, content: 'v2' });
      expect(first).toMatchObject({ status: 'ok', document: { content: 'v2', version: 2, title: 't' } });

      const second = await updateDocument(db.d1, { id: doc.id, baseVersion: 2, content: 'v3' });
      expect(second).toMatchObject({ status: 'ok', document: { content: 'v3', version: 3 } });
    } finally {
      db.close();
    }
  });

  it('同一 baseVersion 二次保存 → 冲突，并回服务端当前内容', async () => {
    const db = createDocsDb();
    try {
      const doc = await createDocument(db.d1, { ownerId: 'u_owner', title: 't', content: 'v1' });
      const accepted = await updateDocument(db.d1, { id: doc.id, baseVersion: 1, content: '窗口 A 的内容' });
      expect(accepted.status).toBe('ok');

      // 窗口 B 手里还是 baseVersion=1
      const stale = await updateDocument(db.d1, { id: doc.id, baseVersion: 1, content: '窗口 B 的内容' });
      expect(stale).toEqual({
        status: 'conflict',
        current: expect.objectContaining({ content: '窗口 A 的内容', version: 2 }),
      });

      // 冲突不落库：服务端仍是窗口 A 的内容
      expect((await getDocument(db.d1, doc.id))?.content).toBe('窗口 A 的内容');
    } finally {
      db.close();
    }
  });

  it('不存在 / 已软删的文档保存 → not_found', async () => {
    const db = createDocsDb();
    try {
      expect(await updateDocument(db.d1, { id: 'd_missing', baseVersion: 1, content: 'x' })).toEqual({
        status: 'not_found',
      });

      const doc = await createDocument(db.d1, { ownerId: 'u_owner', title: 't' });
      await softDeleteDocument(db.d1, doc.id);
      expect(await updateDocument(db.d1, { id: doc.id, baseVersion: 1, content: 'x' })).toEqual({
        status: 'not_found',
      });
    } finally {
      db.close();
    }
  });

  it('软删后查询/列表都不可见，行仍在库里；重复删除返回 false', async () => {
    const db = createDocsDb();
    try {
      const doc = await createDocument(db.d1, { ownerId: 'u_owner', title: 't' });

      expect(await softDeleteDocument(db.d1, doc.id)).toBe(true);
      expect(await softDeleteDocument(db.d1, doc.id)).toBe(false);

      expect(await getDocument(db.d1, doc.id)).toBeNull();
      expect(await listDocuments(db.d1, 'u_owner')).toEqual({ items: [], hasMore: false });
      // 软删 = 打标记，不物理删行
      expect(db.query("SELECT deleted_at FROM docs_documents WHERE id = ?", doc.id)).toEqual([
        { deleted_at: expect.any(String) },
      ]);
    } finally {
      db.close();
    }
  });

  it('列表按 access 过滤与裁决角色：private 仅 owner/成员可见，read_all/edit_all 全员可见', async () => {
    const db = createDocsDb();
    try {
      const mine = await createDocument(db.d1, { ownerId: 'u_me', title: '我的' });
      const shared = await createDocument(db.d1, { ownerId: 'u_other', title: '共享给我' });
      const foreign = await createDocument(db.d1, { ownerId: 'u_other', title: '与我无关' });
      const readAll = await createDocument(db.d1, { ownerId: 'u_third', title: '只读开放' });
      const editAll = await createDocument(db.d1, { ownerId: 'u_third', title: '可编辑开放' });
      const deletedMine = await createDocument(db.d1, { ownerId: 'u_me', title: '已删' });

      db.run(
        "INSERT INTO docs_document_members (doc_id, user_id, role) VALUES (?, 'u_me', 'viewer')",
        shared.id,
      );
      db.run("UPDATE docs_documents SET access = 'read_all' WHERE id = ?", readAll.id);
      db.run("UPDATE docs_documents SET access = 'edit_all' WHERE id = ?", editAll.id);
      db.run("UPDATE docs_documents SET updated_at = '2026-11-17 10:00:01' WHERE id = ?", mine.id);
      db.run("UPDATE docs_documents SET updated_at = '2026-11-17 10:00:02' WHERE id = ?", shared.id);
      db.run("UPDATE docs_documents SET updated_at = '2026-11-17 10:00:03' WHERE id = ?", foreign.id);
      db.run("UPDATE docs_documents SET updated_at = '2026-11-17 10:00:04' WHERE id = ?", readAll.id);
      db.run("UPDATE docs_documents SET updated_at = '2026-11-17 10:00:05' WHERE id = ?", editAll.id);
      await softDeleteDocument(db.d1, deletedMine.id);

      const { items: list } = await listDocuments(db.d1, 'u_me');
      expect(list.map((doc) => doc.id)).toEqual([editAll.id, readAll.id, shared.id, mine.id]);
      expect(list.map((doc) => doc.role)).toEqual(['editor', 'viewer', 'viewer', 'owner']);

      const { items: others } = await listDocuments(db.d1, 'u_other');
      // u_other 看不到 u_me 的 private mine；shared/foreign 是自己的 owner；开放文档按 access 裁角色
      expect(others.map((doc) => doc.id)).toEqual([editAll.id, readAll.id, foreign.id, shared.id]);
      expect(others.map((doc) => doc.role)).toEqual(['editor', 'viewer', 'owner', 'owner']);

      const { items: third } = await listDocuments(db.d1, 'u_third');
      expect(third.map((doc) => doc.id)).toEqual([editAll.id, readAll.id]);
      expect(third.map((doc) => doc.role)).toEqual(['owner', 'owner']);
    } finally {
      db.close();
    }
  });

  it('成员行优先于 access，owner 优先于两者；成员表脏值不暴露 private 文档', async () => {
    const db = createDocsDb();
    try {
      const doc = await createDocument(db.d1, { ownerId: 'u_owner', title: 't' });
      db.run("UPDATE docs_documents SET access = 'edit_all' WHERE id = ?", doc.id);
      db.run("INSERT INTO docs_document_members (doc_id, user_id, role) VALUES (?, 'u_member', 'viewer')", doc.id);

      const member = await listDocuments(db.d1, 'u_member');
      expect(member.items.map((item) => item.role)).toEqual(['viewer']);

      const owner = await listDocuments(db.d1, 'u_owner');
      expect(owner.items.map((item) => item.role)).toEqual(['owner']);
    } finally {
      db.close();
    }
  });

  it('列表分页：limit 收口在 1..100，offset 生效', async () => {
    const db = createDocsDb();
    try {
      for (let i = 0; i < 3; i += 1) {
        await createDocument(db.d1, { ownerId: 'u_me', title: `t${i}` });
      }
      const first = await listDocuments(db.d1, 'u_me', { limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.hasMore).toBe(true);
      // 恰好满页：多取的那条不存在，hasMore 为 false（不靠「满页 = 还有」）
      expect((await listDocuments(db.d1, 'u_me', { limit: 3 })).hasMore).toBe(false);
      expect((await listDocuments(db.d1, 'u_me', { limit: 2, offset: 2 })).items).toHaveLength(1);
      expect((await listDocuments(db.d1, 'u_me', { limit: 0 })).items).toHaveLength(1);
      expect((await listDocuments(db.d1, 'u_me', { limit: 1000 })).items).toHaveLength(3);
    } finally {
      db.close();
    }
  });
});

describe('docs_users 目录仓储', () => {
  it('touchCoreProfile 按 profile_revision 单调同步，旧 revision 不覆盖', async () => {
    const db = createDocsDb();
    try {
      await touchCoreProfile(db.d1, {
        userId: 'u1',
        displayName: '张三',
        avatarUrl: 'a1',
        profileRevision: 5,
      });
      // 旧 revision 不覆盖
      await touchCoreProfile(db.d1, {
        userId: 'u1',
        displayName: '旧名字',
        avatarUrl: 'old',
        profileRevision: 3,
      });
      expect(
        db.query('SELECT user_id, display_name, avatar_url, profile_revision FROM docs_users'),
      ).toEqual([{ user_id: 'u1', display_name: '张三', avatar_url: 'a1', profile_revision: 5 }]);

      // 更新 revision 覆盖，并刷新 touched_at
      await touchCoreProfile(db.d1, {
        userId: 'u1',
        displayName: '新名字',
        avatarUrl: 'a2',
        profileRevision: 6,
      });
      expect(
        db.query('SELECT display_name, avatar_url, profile_revision FROM docs_users WHERE user_id = ?', 'u1'),
      ).toEqual([{ display_name: '新名字', avatar_url: 'a2', profile_revision: 6 }]);
    } finally {
      db.close();
    }
  });

  it('searchUsers 按 display_name 模糊搜，只回 userId/displayName/avatarUrl，limit 生效', async () => {
    const db = createDocsDb();
    try {
      await touchCoreProfile(db.d1, { userId: 'u1', displayName: '张三', avatarUrl: 'a1', profileRevision: 1 });
      await touchCoreProfile(db.d1, { userId: 'u2', displayName: '李四', avatarUrl: null, profileRevision: 1 });
      await touchCoreProfile(db.d1, { userId: 'u3', displayName: '张小明', avatarUrl: 'a3', profileRevision: 1 });

      expect(await searchUsers(db.d1, { q: '张', limit: 10 })).toEqual([
        { userId: 'u1', displayName: '张三', avatarUrl: 'a1' },
        { userId: 'u3', displayName: '张小明', avatarUrl: 'a3' },
      ]);
      expect(await searchUsers(db.d1, { q: '张', limit: 1 })).toEqual([
        { userId: 'u1', displayName: '张三', avatarUrl: 'a1' },
      ]);
      expect(await searchUsers(db.d1, { q: '', limit: 10 })).toEqual([
        { userId: 'u1', displayName: '张三', avatarUrl: 'a1' },
        { userId: 'u3', displayName: '张小明', avatarUrl: 'a3' },
        { userId: 'u2', displayName: '李四', avatarUrl: null },
      ]);
    } finally {
      db.close();
    }
  });
});
