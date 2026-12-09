-- SPDX-License-Identifier: AGPL-3.0-only
-- unself-core（PostgreSQL 变体）：删 module_registry.storage_level 列（PR #421 契约）
--
-- 与 core/0018_drop_storage_level.sql 同一逻辑迁移：storage_level 失去事实承载
-- （落点由部署环境提供，docs/modules.md §4.2），接口面已删，数据面对齐。
-- 存量数据随之丢弃：旧值不再有任何读面（API 已不认识这一列），无迁移价值。
--
-- 迁移安全性（#61 增量安全语句 + 按文件名记账）：单条 DDL；PG 有事务，
-- 但单语句无需显式包裹；记账键去 `.pg` 后与 SQLite 变体一致（`0018_drop_storage_level.sql`）。
-- 已应用迁移禁改，本文件只增不改。
--
-- 实测版本：随 D5 落地时填写（docker compose 起真 PostgreSQL 跑全部迁移，见 PR）。

ALTER TABLE module_registry DROP COLUMN storage_level;
