-- SPDX-License-Identifier: AGPL-3.0-only
-- 0001_baseline.sql 的 PostgreSQL 形态（docs/modules.md §11：两方言各一份迁移，记账键同名）
--
-- 与 migrations/docs/0001_baseline.sql 逐表、逐索引一一对应，语义等价；差异只在两方言
-- 不可能同写的文法上：
--   * `PRAGMA foreign_keys = ON` 不需要：PG 的外键恒生效；
--   * 时间默认值 `datetime('now')` → `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`，
--     与 sqlite 产出同形状的 UTC 文本（`YYYY-MM-DD HH:MM:SS`）；业务写路径由
--     src/sql-time.ts 在应用侧算同一格式，文本列上的排序/比较两边一致。
-- 其余类型（TEXT / INTEGER）、CHECK、IF NOT EXISTS、外键与索引两方言同形，逐字不动。
--
-- 记账规则同 sqlite 侧：整份文件成功才记账，按文件名跳过（账本 unself_migrations_docs）。
-- 幂等硬约束：任何一条失败都会整份重放，所以 CREATE TABLE/INDEX 一律 IF NOT EXISTS。

CREATE TABLE IF NOT EXISTS docs_documents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  deleted_at TEXT
);

-- 成员表：owner 不落行，由 docs_documents.owner_id 判定；这里只存 editor / viewer。
CREATE TABLE IF NOT EXISTS docs_document_members (
  doc_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
  PRIMARY KEY (doc_id, user_id),
  FOREIGN KEY (doc_id) REFERENCES docs_documents(id)
);

CREATE TABLE IF NOT EXISTS docs_document_comments (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  deleted_at TEXT,
  FOREIGN KEY (doc_id) REFERENCES docs_documents(id)
);

-- 我拥有的文档（列表按 updated_at 倒序，deleted_at 参与过滤）。
CREATE INDEX IF NOT EXISTS idx_docs_documents_owner ON docs_documents (owner_id, deleted_at);
-- 列表主扫描：未删行按更新时间倒序。
CREATE INDEX IF NOT EXISTS idx_docs_documents_updated ON docs_documents (deleted_at, updated_at);
-- 共享给我的文档：PK(doc_id, user_id) 只覆盖按 doc 查成员，反向要单独索引。
CREATE INDEX IF NOT EXISTS idx_docs_document_members_user ON docs_document_members (user_id);
-- 评论侧栏按文档取时间线。
CREATE INDEX IF NOT EXISTS idx_docs_document_comments_doc ON docs_document_comments (doc_id, created_at);

-- 导出游标（life-data.ts）走 (created_at, id) / 主键前缀，两方言都有的列，不需要额外身份列。
