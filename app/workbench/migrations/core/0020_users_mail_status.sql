-- SPDX-License-Identifier: AGPL-3.0-only
-- unself-core：users 增 mail_status 列（issue #385，成员停用/启用时邮箱联动结果）
--
-- 取值语义：
--   NULL      无需邮箱联动（该成员没有 email，或实例未启用邮箱开户 mail_stalwart）；
--   'pending' 邮箱请求已与成员状态翻转同时发出、结果未回；
--   'ok'      最近一次联动成功（停用时邮箱已停用，启用时邮箱已启用）；
--   'failed' 最近一次联动失败（成员本地状态已生效，成员列表提示「邮件未成功」，
--            由管理员到邮局后台手动处理，不做后台重试或定期对账）。
--
-- 存量行无需回填：ADD COLUMN 可空且无默认值，存量行落 NULL。
-- 增量安全（#61）：单条 DDL，按文件名记账，已应用文件不改。
-- 实测版本：SQLite 3.54.1（node:sqlite；ADD COLUMN 后 pragma_table_info 见 mail_status TEXT）。

ALTER TABLE users ADD COLUMN mail_status TEXT;
