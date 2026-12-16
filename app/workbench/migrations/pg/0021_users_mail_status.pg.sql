-- SPDX-License-Identifier: AGPL-3.0-only
-- unself-core（PostgreSQL 变体）：users 增 mail_status 列（issue #385，成员停用/启用时邮箱联动结果）
--
-- 与 core/0020_users_mail_status.sql 同一逻辑迁移；三值语义见那份文件注释：
--   NULL     无需邮箱联动（该成员没有 email，或实例未启用邮箱开户 mail_stalwart）；
--   'ok'     最近一次联动成功；
--   'failed' 最近一次联动失败（成员本地状态已生效，由管理员到邮局后台手动处理）。
--
-- 存量行无需回填：ADD COLUMN 可空且无默认值，存量行落 NULL。
-- 增量安全（#61）：单条 DDL，按文件名记账，已应用文件不改。
-- 实测版本：本机无 PG 实例，未跑真库；语法与 core 变体对齐，待 PG 执行器链路实测。

ALTER TABLE users ADD COLUMN mail_status TEXT;
