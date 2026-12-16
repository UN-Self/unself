-- SPDX-License-Identifier: AGPL-3.0-only
-- unself-core（PostgreSQL 变体）：users 增 mail_status 列（issue #385，成员停用/启用时邮箱联动结果）
--
-- 与 core/0020_users_mail_status.sql 同一逻辑迁移；取值语义见那份文件注释：
--   NULL      无需邮箱联动（该成员没有 email，或实例未启用邮箱开户 mail_stalwart）；
--   'pending' 邮箱请求已与成员状态翻转同时发出、结果未回；
--   'ok'      最近一次联动成功；
--   'failed'  最近一次联动失败（成员本地状态已生效，由管理员到邮局后台手动处理）。
--
-- 存量行无需回填：ADD COLUMN 可空且无默认值，存量行落 NULL。
-- 增量安全（#61）：单条 DDL，按文件名记账，已应用文件不改。
-- 实测版本：PostgreSQL 17.12（docker 起 pgvector/pgvector:0.8.7-pg17-bookworm 真库，经生产路径
--   openNodeDatabase → PgControlPlane.applyMigrations 跑完 0001–0021 全链，重开记账幂等「应用 0 / 跳过 21」；
--   再经 toD1Database(PgExecutor) 验过本列读写：置 pending、结算 ok/failed、侧别不符不覆盖、新行落 NULL）。

ALTER TABLE users ADD COLUMN mail_status TEXT;
