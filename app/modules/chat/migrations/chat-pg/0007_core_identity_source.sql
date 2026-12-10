-- SPDX-License-Identifier: GPL-3.0-only
-- #透传：身份来源标记——区分「内置账号」与「OIDC 账号」。
-- 'builtin' / 'oidc' 由 JIT 只信模块 token 的权威 claim（identity_source）写入；
-- NULL = 来源未知 → 资料卡不渲染句柄行。
-- PostgreSQL 形态（#422 双跑）：与 SQLite 侧同一句、同一列。
ALTER TABLE users ADD COLUMN core_identity_source TEXT;
