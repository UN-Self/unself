// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { isValidSpdxExpression } from './spdx';

/**
 * 模块清单（manifest.json）契约 v1：字段冻结（决策 #56/#57，2026-09-17 定稿）。
 * 权威字段表：docs/modules.md §3；本文件是词表与契约版本的权威去处。
 *
 * 冻结字段：id / version / route / runtimes / config / compat / icon / description / permissions
 * 已删除（#56）：capabilities（「模块提供什么功能」不属 core 契约，放错层）与 requires（恒定值、无消费者）。
 * 已删除（PR #421）：storage / tables——数据落点不是模块属性也不是安装选项，
 * 由 core 按部署环境提供（CF 形态 = 专属 D1 库并绑定；自托管 = 专属 schema + 角色）；
 * 模块自带库/桶是唯一例外，写在模块自己的 env 里（docs/modules.md §4.2）。
 * 已收敛（#349 U9）：entry 移出清单——地址只由 core 定（注册表 entry 列；反连 = core 在
 * connect-register 写 /m/<id>/，CF = 装配器写实例地址）。清单里声明 entry 直接拒绝（防双源漂移）。
 */

/**
 * 契约版本（决策 #57）：独立于产品版本，只在破坏性变更时 bump；
 * 增量变更（新字段有默认值、新能力入词表、新端点）不拦人。
 * manifest.compat 省略 = 接受任意版本。
 */
export const CONTRACT_VERSION = '1.0';

/**
 * permissions 能力词表 v1（决策 #56）：门禁——模块向平台请求的权限。
 * 词表归 core 定义并随契约版本走，模块不得自定义；
 * 未知能力在安装（validate/注册）时直接拒绝，不静默忽略（#64：静默丢会致授牌错误）。
 * 未声明即调用对应 Core API → 403（core-api /api/module-api/* 按词放行）。
 */
export const MODULE_PERMISSIONS = ['storage', 'acl', 'notify', 'ai', 'realtime', 'mail'] as const;

/** 能力词表成员类型。 */
export type ModulePermission = (typeof MODULE_PERMISSIONS)[number];

/** 词表 schema：词表外的值直接 parse 失败（未知能力拒绝）。 */
export const ModulePermissionSchema = z.enum(MODULE_PERMISSIONS);

/**
 * 运行体（#369）：模块能跑在哪个进程上——`worker` = workerd，`node` = Node 进程。
 * 只回答「跑在哪」，不回答「怎么接入」：接入由有没有对外地址决定（直连 / 反连），
 * 两种运行体都能走任一接入。原 `docker` 是分发形式不是运行体（docker 里跑的也是 node），
 * 原 `external` 是入站能力不是运行时，两者都不是这根轴上的值，已删。
 */
export const ModuleRuntimeSchema = z.enum(['worker', 'node']);

/** 配置页字段声明（决策 #53/#66）：安装器渲染表单，不执行模块提供的页面。 */
export const ModuleConfigFieldSchema = z.object({
  /** 环境变量 / secret 名。 */
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  /** 中文标签（部署者看到的就是这个）。 */
  label: z.string().min(1),
  /** 字段类型：secret 走 wrangler/docker secret，不落配置文件（docs/modules.md §5）。 */
  type: z.enum(['string', 'secret', 'number', 'boolean', 'enum', 'url', 'json', 'oauth']),
  /** 是否必填。 */
  required: z.boolean().optional(),
  /** 缺省值（json 类型给字符串形态）。 */
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  /** enum 类型的候选。 */
  options: z.array(z.string()).min(1).optional(),
  /** 连接测试标识（pg / s3 / http…），安装器据此提供「测试连接」按钮。 */
  test: z.string().optional(),
});

/** config schema：字段数组（docs/modules.md §5）。 */
export const ModuleConfigSchema = z.array(ModuleConfigFieldSchema);

/** compat 区间（决策 #57）：x.y 形态，min ≤ max；省略 = 接受任意契约版本。 */
export const ContractCompatSchema = z
  .object({
    min: z.string().regex(/^\d+\.\d+$/),
    max: z.string().regex(/^\d+\.\d+$/),
  })
  .refine((v) => compareContractVersion(v.min, v.max) <= 0, {
    message: 'compat.min 必须 ≤ compat.max',
  });

/** 比较两个 x.y 契约版本：负 = a<b，0 = 相等，正 = a>b。 */
export function compareContractVersion(a: string, b: string): number {
  const [aMajor, aMinor] = a.split('.').map(Number);
  const [bMajor, bMinor] = b.split('.').map(Number);
  return (aMajor ?? 0) - (bMajor ?? 0) || (aMinor ?? 0) - (bMinor ?? 0);
}

/**
 * 模块清单契约 v1（docs/modules.md §3 字段冻结表）。
 * 硬护栏（schema 层直接拒绝）：coreOrigin 禁止 '*'/空串且跨域时必须 https（决策 #63）。
 * 其余语义检查（六类）在 validate 模块；数据落点不在此声明（见文件头注 v2 删除记录）。
 */
export const ModuleManifestSchema = z
  .object({
    /** 模块 id：默认命名来源，不是实例身份（实例 id 由 core 定，见 docs/modules.md 第 8 节）；小写字母开头。 */
    id: z.string().regex(/^[a-z][a-z0-9-]+$/),
    /** semver 版本号（x.y.z）；实例侧确切版本另记在 unself.lock。 */
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    /** 本模块支持跑在哪（决定可选的部署 mode，决策 #54）；至少一项。 */
    runtimes: z.array(ModuleRuntimeSchema).min(1),
    /** 挂载路由建议值，必须以 /m/ 开头；同域路径制下由装配器生成 /m/<id>/*。 */
    route: z.string().startsWith('/m/'),
    /** 权限门禁声明（词表见 MODULE_PERMISSIONS）；省略 = 不调用任何需授权的 Core API。 */
    permissions: z.array(ModulePermissionSchema).optional(),
    /** 配置页字段声明（#53/#66）。 */
    config: ModuleConfigSchema.optional(),
    /** 契约版本区间（#57）；省略 = 接受任意版本。 */
    compat: ContractCompatSchema.optional(),
    /** 壳展示用描述（可选）。 */
    description: z.string().optional(),
    /** Lucide 图标名（可选）；缺省/未知回退模块名首字，拒绝 emoji。 */
    icon: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    /**
     * 壳页面 origin（决策 #63）：跨域模块的 SDK 用它做入站消息校验、浏览器侧
     * 直调 Core API 的基准；同域路径制模块可省略（运行时取当前 origin）。
     * 硬禁止 '*'（superRefine）——通配等于向任意页面泄露模块 token。
     */
    coreOrigin: z.string().optional(),
    /**
     * 模块自身的许可证（SPDX 表达式，如 `MIT` / `Apache-2.0` / `MIT OR Apache-2.0`，
     * issue #292；契约 v1 增量字段，有默认值故不 bump CONTRACT_VERSION，决策 #57）。
     * pack 用它写 npm 生成的 `package.json.license`；省略 = 回落平台默认（AGPL-3.0-only）。
     * 只验形状不查表（见 ./spdx），非法形状在 schema 层直接拒绝。
     */
    license: z
      .string()
      .refine(isValidSpdxExpression, {
        message: 'license 不是合法的 SPDX 表达式形状（如 MIT / Apache-2.0 / "MIT OR Apache-2.0"）',
      })
      .optional(),
  })
  .superRefine((manifest, ctx) => {
    // 决策 #63 硬禁止：coreOrigin 回落 '*' = 允许任意页面向模块投递 token——直接拒绝
    if (manifest.coreOrigin === '*') {
      ctx.addIssue({
        code: 'custom',
        path: ['coreOrigin'],
        message: 'coreOrigin 禁止 "*"（决策 #63）：通配等于向任意页面泄露模块 token，必须填壳的确切 https origin',
      });
    }
    if (manifest.coreOrigin !== undefined && manifest.coreOrigin !== '') {
      const origin = normalizeOrigin(manifest.coreOrigin);
      if (origin === null || origin !== manifest.coreOrigin || !origin.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['coreOrigin'],
          message: `coreOrigin=${manifest.coreOrigin} 不是合法的 https origin（应为 https://host[:port] 形态，决策 #63）`,
        });
      }
    }
    // #349 U9 地址只由 core 定：清单不再承载 entry（字段已从 schema 移除，zod 对象层
    // 自动剥离）——自报/装配链路靠「parse 后落库」自然剥掉地址，真值面只剩注册表 entry 列。
  });

/** URL → origin 归一化：非 http(s)/解析失败 → null（供 coreOrigin 校验共用）。 */
function normalizeOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export type ModuleManifest = z.infer<typeof ModuleManifestSchema>;
