-- SPDX-License-Identifier: AGPL-3.0-only
-- 0002：docs_documents.access 权限面 + docs_users 全局用户目录（#448 D15）
--
-- 幂等：SQLite 没有 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，而 docs 迁移要求每份 SQL
-- 可被重复应用（测试库与失败重放都会整份重跑），所以这里用建新表 → 拷贝 → 换名的方式
-- 追加 access 列；每步都可重放。存量未删除文档回填 read_all，已删除文档落 private；
-- 迁移后新建文档由仓储层显式写 private（不依赖列默认值）。
-- 两方言语义一致，PostgreSQL 形态见 migrations/docs-pg/0002_access_and_users.sql。

PRAGMA foreign_keys = OFF;

DROP TABLE IF EXISTS docs_documents_new;

CREATE TABLE docs_documents_new (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  access TEXT CHECK (access IN ('private', 'read_all', 'edit_all'))
);

INSERT INTO docs_documents_new (
  id, title, content, owner_id, version, created_at, updated_at, deleted_at, access
)
SELECT
  id, title, content, owner_id, version, created_at, updated_at, deleted_at,
  CASE WHEN deleted_at IS NULL THEN 'read_all' ELSE 'private' END
FROM docs_documents;

DROP TABLE docs_documents;

ALTER TABLE docs_documents_new RENAME TO docs_documents;

CREATE INDEX IF NOT EXISTS idx_docs_documents_owner ON docs_documents (owner_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_docs_documents_updated ON docs_documents (deleted_at, updated_at);

PRAGMA foreign_keys = ON;

-- 用户目录：按 core 的 profile_revision 单调同步名字/头像（不落作者名快照到评论表）。
CREATE TABLE IF NOT EXISTS docs_users (
  user_id TEXT PRIMARY KEY,
  display_name TEXT,
  avatar_url TEXT,
  profile_revision INTEGER NOT NULL,
  touched_at TEXT
);
