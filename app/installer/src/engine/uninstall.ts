// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块卸载（#270；PR #421 改口径：卸载 = 删专属资源，不逐表 DROP）。
 *
 * 卸载策略 = **平台删该模块的专属资源**（`@unself/contracts` 的 `MODULE_UNINSTALL_STRATEGY` /
 * `platformUninstallPlan()` 是契约定案，不是本文件另定）：CF 形态删整个专属 D1 库
 * （`unself-<id>`，与装配期 `ensureD1(dedicatedDbNameFor(id))` 建库一一对应）。
 * 引擎只有「上传 Worker」通道，调不到模块入口对象；存量模块也没有 `/life/purge`。
 *
 * 执行顺序（硬）：
 *   ① 撤 zone 路由（domain 形态）→ ② 删模块 Worker → ③ 删专属 D1 库（整库删，库内
 *   各模块数据表与迁移记账表 `unself_migrations_<id>` 随库消失，#248/#255 同一套记账
 *   不需要单独清）→ ④ 注册表删行（行没了 = `checkTokenGate` 404 = 该模块 token 失效）
 *   → ⑤ 更新 `unself.lock` 台账（模块条目 + 专属库 + worker 台账一并去除）。
 *
 * 「不许误删」硬规则：只删 `unself-<id>` 这一个专属库；core / modules 共享库与别人的
 * 专属库一律不碰。库不存在（本来没装 / CF 形态前老实例）→ 幂等跳过。
 *
 * 幂等：路由不存在/Worker 不存在/专属库不存在/注册表无该行 → 记日志继续，不报错。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ModuleManifestSchema, platformUninstallPlan, type PlatformUninstallPlan } from '@unself/contracts';
import { writeConfig } from './assemble';
import { CredentialsMissingError, credentialsMissingMessage, resolveAuth } from './auth';
import { createCoreControlPlane } from './control-plane';
import { loadUnselfConfig, type UnselfConfig } from './config';
import { LOCK_FILENAME, parseLockText, serializeLock } from './lock';
import { dedicatedDbNameFor } from './migrate';
import { moduleRoutePattern } from './module-url';
import { registryDeleteSql } from './registry';
import {
  activeResourceNamespace,
  coreDbName,
  moduleWorkerName,
  setResourceNamespace,
} from './naming';
import {
  CloudflareApiError,
  d1List,
  d1Query,
  d1Delete,
  deleteWorker,
  findAccountId,
  findZone,
  removeRoutesForPatterns,
  RestClient,
} from './rest';

/** 卸载结果（打印/断言用）。 */
export interface RemoveModuleResult {
  moduleId: string;
  /** 生效卸载计划（契约 `platformUninstallPlan`：按 id 定位的专属资源形态）。 */
  plan: PlatformUninstallPlan;
  /** 专属 D1 库是否已删（selfManagedStorage 模块为 false；库不存在时也 false，幂等）。 */
  databaseDeleted: boolean;
  routeRemoved: boolean;
  workerDeleted: boolean;
  removedFromRegistry: boolean;
  lockUpdated: boolean;
}

export interface RemoveModuleOptions {
  /** 实例目录（unself.lock / unself.config.jsonc 所在，与 runNineSteps 同一 rootDir 口径）。 */
  rootDir: string;
  moduleId: string;
  /** REST 客户端（测试注入；缺省由凭证解析新建）。 */
  client?: RestClient;
  /** 覆盖配置（测试注入；缺省 loadUnselfConfig(rootDir)）。 */
  configOverride?: UnselfConfig;
  log?: (msg: string) => void;
}

/** 卸载主入口（命名空间状态只活在本次运行内，与 runNineSteps 同规）。 */
export async function removeModule(input: RemoveModuleOptions): Promise<RemoveModuleResult> {
  const config = input.configOverride ?? (await loadUnselfConfig(input.rootDir));
  const prevNamespace = activeResourceNamespace();
  setResourceNamespace(config.namespace);
  try {
    return await removeModuleInner(input, config);
  } finally {
    setResourceNamespace(prevNamespace);
  }
}

async function removeModuleInner(input: RemoveModuleOptions, config: UnselfConfig): Promise<RemoveModuleResult> {
  const { rootDir, moduleId } = input;
  const log = input.log ?? (() => {});
  const client = input.client ?? (await defaultClient(log));
  const accountId = await findAccountId(client);
  if (!accountId) throw new Error('无法解析 CF 账户（GET /accounts 失败或为空）——检查凭证');

  const workerName = moduleWorkerName(moduleId);
  const lockPath = join(rootDir, LOCK_FILENAME);
  const dbs = await d1List(client, accountId);
  const coreDb = dbs.find((db) => db.name === coreDbName());

  // ---- 读注册表快照（只取模块 id；删除对象由 id 派生，manifest 不再承载落点） ----
  let plan: PlatformUninstallPlan = platformUninstallPlan({ id: moduleId });
  let registryFound = false;
  if (coreDb) {
    try {
      const coreCp = createCoreControlPlane(client, accountId, coreDb.uuid);
      const entry = (await coreCp.readRegistry()).find((m) => m.id === moduleId);
      if (entry && entry.manifest && typeof entry.manifest === 'object') {
        // parse 只为验快照合法性（新契约无 storage/tables 字段）；卸载按 id 删专属资源，不读 manifest 内容
        ModuleManifestSchema.parse(entry.manifest);
        plan = platformUninstallPlan({ id: moduleId });
        registryFound = true;
        log(`注册表快照在案：${moduleId}（卸载按 id 删专属资源）`);
      }
    } catch (err) {
      log(`注册表不可读（${err instanceof Error ? err.message : String(err)}）——照常按 id 卸载`);
    }
  } else {
    log(`core 库 ${coreDbName()} 不存在——跳过注册表读取`);
  }
  if (!registryFound) {
    log(`注册表无模块 ${moduleId} 快照：按幂等处理（照常删专属资源与 Worker）`);
  }

  // ---- ① 撤 zone 路由（domain 形态；workers.dev 形态无路由） ----
  let routeRemoved = false;
  if (config.domain) {
    const zone = await findZone(client, config.domain);
    if (!zone) {
      log(`未解析到 ${config.domain} 的 zone——跳过路由删除（幂等）`);
    } else {
      await removeRoutesForPatterns(client, zone.id, [moduleRoutePattern(config.domain, moduleId)], log);
      routeRemoved = true;
    }
  } else {
    log('未配置 domain（workers.dev 形态）：无 zone 路由可撤');
  }

  // ---- ② 删模块 Worker（不存在 → 幂等） ----
  let workerDeleted = false;
  try {
    await deleteWorker(client, accountId, workerName);
    workerDeleted = true;
    log(`已删除模块 Worker ${workerName}`);
  } catch (err) {
    if (isMissingWorker(err)) {
      log(`模块 Worker ${workerName} 不存在（幂等）`);
    } else {
      throw err;
    }
  }

  // ---- ③ 删专属 D1 库（PR #421 口径：卸载 = 删库，不逐表 DROP） ----
  // 库名与装配期 ensureD1(dedicatedDbNameFor(id)) 建库一一对应；整库删后模块数据表与
  // 记账表 unself_migrations_<id>（#248/#255 同一套）随库消失，无需单独清。
  let databaseDeleted = false;
  if (plan.resource === 'dedicated-database' && !plan.selfManagedStorage) {
    const targetName = dedicatedDbNameFor(moduleId);
    const target = dbs.find((db) => db.name === targetName);
    if (!target) {
      log(`专属库 ${targetName} 不存在（幂等：本来没装或老实例）`);
    } else {
      // CF 对不存在库的 DELETE 回 404：并发卸载/重跑时按幂等处理，其余错误照抛
      try {
        await d1Delete(client, accountId, target.uuid);
        databaseDeleted = true;
        log(`已删除专属库 ${targetName}（整库删：数据表与记账表 unself_migrations_${moduleId.replaceAll('-', '_')} 随库消失）`);
      } catch (err) {
        const missing = err instanceof CloudflareApiError && err.status === 404;
        if (!missing) throw err;
        log(`专属库 ${targetName} 已不存在（幂等）`);
      }
    }
  } else {
    // 自托管形态（专属 schema，未落地）或模块自带库：平台不碰数据
    log(`卸载计划 ${plan.resource}${plan.selfManagedStorage ? '（模块自管存储）' : ''}：平台不删数据资源`);
  }

  // ---- ④ 注册表删行（行没了 = checkTokenGate 404 = 该模块 token 失效） ----
  let removedFromRegistry = false;
  if (coreDb) {
    const res = await d1Query(client, accountId, coreDb.uuid, registryDeleteSql(), [moduleId]);
    removedFromRegistry = res.meta.changes > 0;
    log(removedFromRegistry ? `注册表已移除 ${moduleId}（该模块 token 自此失效）` : `注册表本无 ${moduleId}（幂等）`);
  }

  // ---- ⑤ 更新 unself.lock：去模块条目 + 去专属库/worker 台账（保留其余资源台账） ----
  let lockUpdated = false;
  if (existsSync(lockPath)) {
    const lock = parseLockText(await readFile(lockPath, 'utf8'));
    const modules = { ...lock.modules };
    delete modules[moduleId];
    const resources = lock.resources ?? { d1: [], kv: [], r2: [], workers: [] };
    const next = {
      ...lock,
      generatedAt: new Date().toISOString(),
      modules,
      resources: {
        ...resources,
        d1: resources.d1.filter((d) => d.name !== dedicatedDbNameFor(moduleId)),
        workers: resources.workers.filter((w) => w.name !== workerName),
      },
    };
    await writeConfig(lockPath, serializeLock(next));
    lockUpdated = true;
    log('unself.lock 已更新（移除模块条目与专属库/worker 台账）');
  }

  return {
    moduleId,
    plan,
    databaseDeleted,
    routeRemoved,
    workerDeleted,
    removedFromRegistry,
    lockUpdated,
  };
}

/** Worker 不存在（CF 404 / 10049）→ 幂等；其余错误照抛。 */
function isMissingWorker(err: unknown): boolean {
  if (err instanceof CloudflareApiError) {
    return err.status === 404 || err.code === 10049;
  }
  return false;
}

/** 默认 REST 客户端：env token → 借 wrangler OAuth（与九步同一套 resolveAuth）。 */
async function defaultClient(log: (m: string) => void): Promise<RestClient> {
  const cred = await resolveAuth({ log });
  if (!cred) {
    throw new CredentialsMissingError(credentialsMissingMessage());
  }
  if (cred.warning) log(`⚠ ${cred.warning}`);
  return new RestClient({ token: cred.token });
}
