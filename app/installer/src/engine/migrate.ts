// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块迁移与包内迁移执行（#248；PR #421 后数据落点随 core 走，不是安装选项）。
 *
 * 落点（docs/modules.md §4.2，由部署环境推出，manifest 不再声明）：
 * - CF 形态：core 给每个模块**无条件**开专属 D1 库（`unself-<id>`）并绑定 `<ID>_DB`；
 *   包内迁移建表（表名 `<模块id>_` 前缀 + 独立记账表）。
 * - 自托管形态：专属 schema + 角色（未落地，docs/modules.md §11）。
 * - 模块自带库/桶是唯一例外：模块在自己 env 里写外部连接，平台不建不碰，安装器不探测。
 *
 * 失败处理（#61 硬）：停住并指出「模块 / 文件 / 第几条语句」，不自动重试、不自动回滚。
 *
 * #255：DO 迁移 tag 的「是否已应用」= **模块记账表里的事实**（`doMigrationLedgerName`），
 * 与「脚本是否存在」彻底解耦（planDoMigrations）。
 */
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { splitSqlStatements } from '@unself/contracts';
import { resourceName } from './naming';

/**
 * 模块专属库名（#421：CF 形态每个模块无条件开专属 D1 `unself-<id>`；带 UNSELF_RESOURCE_PREFIX 时随前缀，#257）。 */
export function dedicatedDbNameFor(moduleId: string): string {
  return resourceName(moduleId);
}

/**
 * DO 迁移 tag 在模块记账表里的条目名（#255）：与 SQL 文件名**同表**、不同命名空间
 * ——复用 #248 的 `unself_migrations_<模块>`，不另造第二套记账（决策 #55/#64）。
 */
export function doMigrationLedgerName(tag: string): string {
  return `do-migration:${tag}`;
}

/** 包配置里声明的 DO 迁移（wrangler migrations 数组的一项）。 */
export interface DoMigrationDeclaration {
  tag: string;
  new_sqlite_classes: string[];
}

/** 一次脚本上传要带的 DO 迁移元数据（形状同 WorkerUpload.migrations）。 */
export interface DoMigrationPlan {
  oldTag?: string;
  newTag: string;
  steps: Array<Record<string, unknown>>;
  /** 本次要应用的 tag（按声明序，与 steps 一一对应）——上传成功后逐条记账。 */
  tags: string[];
}

/**
 * DO 迁移计划（#255）：判定依据是**模块记账表里已记的 tag**（事实），
 * 不再用「脚本是否存在」当「DO 类是否已建」的代理（两者不等价：占位 stub / 手工
 * wrangler 部署都会让脚本已存在而类未建）。
 *
 * - `declared` 按包配置顺序（wrangler migrations 数组顺序即应用顺序）；
 * - 全部 tag 已记账 → `undefined`（幂等重传不带 migrations；重复 tag 会被 CF 拒：
 *   `Migration tag precondition failed; current tag is <t>`，实测版本见 #255 探针记录）；
 * - `oldTag` = 首个未记账 tag 之前最后一个已记账 tag（无则省略 = 无前序迁移的首应用）；
 * - 未记账 tag 逐个生成 `new_sqlite_classes` 步，`newTag` = 最后一个声明 tag。
 *
 * 记账不连续（后面的 tag 已记、前面的未记）说明库里有夹缝——宁停不住，报出具体 tag。
 */
export function planDoMigrations(input: {
  declared: DoMigrationDeclaration[];
  appliedNames: string[];
}): DoMigrationPlan | undefined {
  const applied = new Set(input.appliedNames);
  let oldTag: string | undefined;
  let newTag: string | undefined;
  const steps: Array<Record<string, unknown>> = [];
  const tags: string[] = [];
  for (const decl of input.declared) {
    if (applied.has(doMigrationLedgerName(decl.tag))) {
      if (steps.length > 0) {
        throw new Error(
          `DO 迁移记账不连续：tag "${decl.tag}" 已记账，但更早的 tag 尚未记账（前一个待应用 tag "${newTag}"）——` +
            '先核对该模块记账表，不要带着夹缝部署',
        );
      }
      oldTag = decl.tag;
      continue;
    }
    steps.push({ new_sqlite_classes: [...decl.new_sqlite_classes] });
    tags.push(decl.tag);
    newTag = decl.tag;
  }
  if (!newTag || steps.length === 0) return undefined;
  return { ...(oldTag !== undefined ? { oldTag } : {}), newTag, steps, tags };
}

/**
 * 分表隔离护栏③（决策 #55，docs/modules.md §6）的硬校验：**单一实现住 @unself/contracts**
 * （`shared-guards.ts`），发布期 `unself module validate` 与装配期这里共用一份，防两处漂移。
 *
 * 装配时执行，违者停住。申报清单已随 PR #421 删除——对照清单 = 迁移实际建出的表全集
 * （契约 validate 同款），因此护栏实际产「跨模块外键 + SQL 形状」两类问题；
 * `<模块id>_` 前缀降为命名约定（`tablePrefixFor`，专属库库级隔离后不再硬拦）。
 * `checkSharedGuards` 返回人话消息（既有接口）；结构化问题用 `sharedGuardProblems`。
 */
export { checkSharedGuards, foreignKeyTargets, tablePrefixFor } from '@unself/contracts';

/** 读目录下 .sql 文件（文件名升序；记账契约：000N_描述.sql 只增不改）。 */
export async function readSqlFiles(dir: string): Promise<Array<{ name: string; sql: string }>> {
  if (!existsSync(dir)) return [];
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  const files: Array<{ name: string; sql: string }> = [];
  for (const name of names) {
    files.push({ name, sql: await readFile(join(dir, name), 'utf8') });
  }
  return files;
}

/** 迁移模块目录：migrations/<模块id>/（包布局 §2；平台库落点用，自带库模块自管）。 */
export function migrationDirFor(moduleDir: string, moduleId: string): string {
  return join(moduleDir, 'migrations', moduleId);
}

/**
 * 失败定位（#61）：把「文件内第 N 条语句」翻译成模块级人话错误并抛出。
 * 语句序号与 @unself/contracts 的 splitSqlStatements 同一切分（防两张皮）。
 */
export function migrationFailure(input: { moduleId: string; file: string; sql: string; cause: unknown }): Error {
  const statements = splitSqlStatements(input.sql);
  const raw = input.cause instanceof Error ? input.cause.message : String(input.cause);
  // 在失败语句附近找线索：错误消息里的关键词命中哪条语句（如 near "xxx"）
  let index = -1;
  const near = /near\s+["'`]?([A-Za-z0-9_]+)/i.exec(raw)?.[1];
  if (near) {
    index = statements.findIndex((s) => new RegExp(`\\b${near}\\b`, 'i').test(s));
  }
  if (index < 0) {
    for (let i = 0; i < statements.length; i++) {
      const head = statements[i]!.slice(0, 20);
      if (head.length > 0 && raw.includes(head)) {
        index = i;
        break;
      }
    }
  }
  const where = index >= 0 ? `第 ${index + 1} 条语句` : `第 ? 条语句（共 ${statements.length} 条）`;
  const detail = index >= 0 ? `\n  语句原文：${statements[index]!.slice(0, 120)}` : '';
  return new Error(
    `迁移失败（停住，不自动重试/不回滚）：模块 ${input.moduleId} / 文件 ${input.file} / ${where}\n` +
      `  原因：${raw}${detail}\n` +
      `  修复：改好迁移文件（只增不改规则适用于已应用文件；新库直接重建）后重跑装配`,
  );
}
