-- SPDX-License-Identifier: GPL-3.0-only
-- 0003_core_avatar.sql 的 PostgreSQL 形态（#422 双跑）：与 SQLite 侧同一句、同一列。
ALTER TABLE users ADD COLUMN core_avatar_url TEXT;
