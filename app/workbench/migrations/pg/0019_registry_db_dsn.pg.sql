-- SPDX-License-Identifier: AGPL-3.0-only
-- unself-core（PostgreSQL 变体）：module_registry 增 db_dsn 列（issue #422）
--
-- 与 core/0019_registry_db_dsn.sql 同一逻辑迁移：ADD COLUMN db_dsn TEXT 可空，
-- 承载下发给模块的专属连接串（自托管形态）；值域、明文纪律、迁移安全性见那份文件的注释。
--
-- 方言政策（#103①）：迁移按方言分文件、分歧处分文件；本文件与 SQLite 变体当前落在
-- 同一可移植子集上，语句一一对应。
--
-- 实测版本：PostgreSQL 15.4（docker 起真库跑完 0001–0019 全链，再实测专属 schema/角色
-- 开通与 `DROP SCHEMA … CASCADE` + `DROP ROLE` 回收，见 PR）。

ALTER TABLE module_registry ADD COLUMN db_dsn TEXT;
