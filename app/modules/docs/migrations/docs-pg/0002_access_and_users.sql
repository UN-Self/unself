-- SPDX-License-Identifier: AGPL-3.0-only
-- 0002：docs_documents.access 权限面 + docs_users 全局用户目录（#448 D15）
--
-- 与 migrations/docs/0002_access_and_users.sql 同一份逻辑迁移：
-- 加 access 列（先可空）→ 存量未删除文档回填 read_all、已删除文档落 private
-- → 默认值收回 private。迁移后新建文档由仓储层显式写 private。
-- PostgreSQL 用 ADD COLUMN IF NOT EXISTS，可重复应用。

ALTER TABLE docs_documents ADD COLUMN IF NOT EXISTS access TEXT
  CHECK (access IN ('private', 'read_all', 'edit_all'));

UPDATE docs_documents
   SET access = CASE WHEN deleted_at IS NULL THEN 'read_all' ELSE 'private' END
 WHERE access IS NULL;

ALTER TABLE docs_documents ALTER COLUMN access SET DEFAULT 'private';

-- 用户目录：按 core 的 profile_revision 单调同步名字/头像（不落作者名快照到评论表）。
CREATE TABLE IF NOT EXISTS docs_users (
  user_id TEXT PRIMARY KEY,
  display_name TEXT,
  avatar_url TEXT,
  profile_revision INTEGER NOT NULL,
  touched_at TEXT
);
