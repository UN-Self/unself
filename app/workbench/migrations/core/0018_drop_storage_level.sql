-- SPDX-License-Identifier: AGPL-3.0-only
-- unself-core：删 module_registry.storage_level 列（PR #421 契约，docs/modules.md §4.2）
--
-- 背景：模块数据落点不再是安装选项，由 core 按部署环境提供（专属 D1 绑定 / 专属 schema
-- 下发，见 §4.2）——「用户为每个模块选 core/self」的列失去了事实承载，接口面
-- （STORAGE_LEVELS / RegistryEntry.storage_level / zod storage_level）已随 PR #421 删除，
-- 本迁移把数据面一并对齐。0012 建列、0014 收敛值域，0018 删列：列的生命周期就此闭环。
--
-- 为什么 DROP COLUMN 而不是重建表：SQLite ≥ 3.35 的 ALTER TABLE ... DROP COLUMN
-- 原生支持（本机 node:sqlite 3.54.0 实测；D1 底层 SQLite 同样 ≥ 3.35），直接删列即可，
-- 不需要 0017 那种「新表 → 拷数据 → 换名」。0003 的索引不含 storage_level，不受影响。
-- 存量数据随之丢弃：旧值不再有任何读面（API 已不认识这一列），无迁移价值。
--
-- 迁移安全性（#61 增量安全语句 + 按文件名记账）：单条 DDL，重放时列已不存在会报错，
-- 但按文件名记账后不会重放（已应用文件跳过）；已应用迁移禁改，本文件只增不改。
-- D1 无 BEGIN/COMMIT，逐条执行——本文件只有一条语句，无需事务包裹。
--
-- 实测版本：SQLite 3.54.0（node:sqlite；DROP COLUMN 后 PRAGMA table_info 无此列）。

ALTER TABLE module_registry DROP COLUMN storage_level;
