// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 模块生命周期契约（PRODUCT_SPEC §5.4）：manifest 之外的生命周期接口与导出/清除数据形状。
 *
 * ## 卸载定案（#270 定案；PR #421 改口径）：平台删专属资源，**无模块内卸载钩子**
 *
 * 卸载（W4 验收④「卸载走生命周期端点导出与清理，验完库里无残留表」）由**平台**执行，
 * 删的是该模块的**专属资源**：CF 形态删整个专属 D1 库，自托管形态删专属 schema + 角色
 * （落点由部署环境推出，manifest 不再声明——原 `storage.declaration` + `manifest.tables`
 * 逐表 DROP 口径已删）；模块自带库/桶（自己的 env 里写了外部连接）平台不碰。
 * 随后清理该模块的迁移记账表 `unself_migrations_<id>`（#248/#255 同一套记账）。
 * 引擎只持有「上传 Worker」通道，无法调用模块入口对象；且存量模块（如 chat）并未实现
 * `/life/purge`——把钩子设为卸载必选会让卸载对现有模块直接不可用。故卸载**不做**钩子。
 *
 * 导出（备份剧本）仍是模块面：M0/M1 阶段的真值是 HTTP 端点 `GET /life/export`
 * （模块路由下，路径逻辑同 Hello 的 /life/*），卸载不依赖它。
 * 下方的 ModuleLifecycle 对象接口保持「预留」：M6 备份编排需要时才接入，
 * 模块在自身入口导出该对象；此前它只是形状约定，不要按它实现，也不是卸载路径。
 */

/**
 * 模块生命周期接口（**预留，非卸载路径**）。
 * 模块在自身入口导出一个实现（如 `export const lifecycle: ModuleLifecycle`），
 * 备份/离职流程按接口调用，不进入模块内部实现；卸载见文件头注的 #270 定案。
 * ⚠ 注意：截至 M2，此对象接口尚未在运行时接入——当前真值见文件头注（HTTP 端点）。
 */
export interface ModuleLifecycle {
  /** 按表前缀全量导出：JSON + 文件引用（§5.4 管理员「导出并删除」与备份剧本用）。 */
  export(): Promise<ExportBundle>;
  /** 彻底清除本模块全部表与对象前缀（§5.4 卸载「直接删除」剧本用）。 */
  purge(): Promise<void>;
}

/**
 * 模块全量导出包（§5.4）：JSON 表数据 + 文件引用，不含二进制内容。
 * 备份 = core 导一次 + modules 按表导出启用模块 + R2 整体（§5.4）。
 * 表按「模块专属库/schema 内的表」理解：库/schema 整体属该模块，无需逐表申报
 * （原 manifest.tables 申报清单随 PR #421 删除）。
 */
export interface ExportBundle {
  /** 契约版本，当前恒为 1。向上兼容用版本号演进。 */
  version: 1;
  /** 导出模块 id（模块专属资源域）。 */
  moduleId: string;
  /** 导出时间（ISO 8601 UTC）。 */
  exportedAt: string;
  /** 每张表一个条目，键为去前缀表名（如 `hello_counter`）。 */
  tables: Record<string, ExportTable>;
  /** 存储层对象引用（R2/S3 键，不含二进制内容）。 */
  files: ExportFileRef[];
}

/**
 * 导出包内单张表的条目。
 * 仅服务于 `/life/export` 导出剧本（备份形状约定），与卸载口径无关——卸载不再逐表删，
 * 本类型保留不影响卸载。
 */
export interface ExportTable {
  /** 行 schema 版本（默认 1），随模块迁移演进。 */
  schemaVersion: number;
  /** 全量行数据；行形状归模块自己的 schema 管，契约不做二次校验。 */
  rows: unknown[];
}

/** 导出包内的存储对象引用。 */
export interface ExportFileRef {
  /** 存储层完整对象键（含模块前缀，如 `hello/xx.png`）。 */
  key: string;
  /** 字节大小；未知时省略。 */
  size?: number;
  /** 可选 MIME 类型。 */
  contentType?: string;
}

/** CreateModuleSDKOptions 风格的导出参数（保留供导出工具复用）。 */
export interface ExportOptions {
  /** 导出模块 id。 */
  moduleId: string;
}

// ---------------------------------------------------------------------------
// 卸载策略（#270 定案；引擎/安装器消费）
// ---------------------------------------------------------------------------

/**
 * 卸载策略（#270 定案，2026-09-18；PR #421 改删整库口径）：
 * - `platform-resources-cleanup`：平台删除该模块的专属资源（CF 专属 D1 库 /
 *   自托管专属 schema），不逐表删（**当前唯一取值**，见文件头注的定案理由）；
 * - `module-hook`：Core 调模块入口的 ModuleLifecycle.purge()（预留，未实现）。
 */
export type ModuleUninstallStrategy = 'platform-resources-cleanup' | 'module-hook';

/** 当前生效的卸载策略（契约层常量，避免引擎与文档各写一份口径）。 */
export const MODULE_UNINSTALL_STRATEGY: ModuleUninstallStrategy = 'platform-resources-cleanup';

/**
 * 平台卸载计划：由模块 id 推出「该删哪个专属资源」，是卸载的**唯一**删除依据。
 * 资源名由部署侧统一规则从 id 派生（引擎/安装器各自实现，见 core/contracts 外）——
 * 契约层只锁定「按 id 定位专属资源、整库整 schema 删」这个口径，不承载资源命名。
 */
export interface PlatformUninstallPlan {
  moduleId: string;
  /** 待删的专属资源形态：CF = 专属 D1 库；自托管 = 专属 schema（含角色）。 */
  resource: 'dedicated-database' | 'dedicated-schema';
  /**
   * 自带库/桶的模块平台不碰（模块自己的 env 里写了外部连接）：core 建 Worker 时
   * 能从 env 看出自管，标记 true 后卸载只删 Worker/路由，不动数据。
   */
  selfManagedStorage?: boolean;
}

/**
 * 平台卸载计划（PR #421）：专属资源随部署环境由 core 提供，manifest 无落点字段——
 * 计划只含模块 id + 资源形态；CF 形态删整个专属 D1 库，自托管删整个 schema。
 * 自托管形态当前未落地（docs/modules.md §11 待定），resource 取 CF 默认值，
 * 部署侧落地专属 schema 后改传真实形态。
 */
export function platformUninstallPlan(manifest: { id?: string }): PlatformUninstallPlan {
  return {
    moduleId: manifest.id ?? '',
    resource: 'dedicated-database',
  };
}
