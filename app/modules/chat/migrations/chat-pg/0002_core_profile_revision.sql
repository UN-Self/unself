-- SPDX-License-Identifier: GPL-3.0-only
-- 0002_core_profile_revision.sql 的 PostgreSQL 形态（#422 双跑）：与 SQLite 侧同一句、同一列。
ALTER TABLE users ADD COLUMN core_profile_revision INTEGER NOT NULL DEFAULT -1;
