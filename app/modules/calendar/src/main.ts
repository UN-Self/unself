// SPDX-License-Identifier: AGPL-3.0-only
/**
 * calendar 的 node 入口（#364/#361 Docker/npm 分发形态；发布走 package.json bin）。
 *
 * 同一份业务代码（src/index.ts）两边共用，差别只有「谁往 env 里塞东西」：
 * CF 装配态由平台注入 D1/JWKS/vars；自部署态由 @unself/sdk/host 补齐：
 *
 * - `env.DB` → D1 形状绑定。按部署环境二选一（docs/modules.md §4.2「落点随 core 走」）：
 *   握手拿到平台库 DSN（`MODULE_DB_DSN`）就用 `createPostgresD1`（core 开的专属 schema），
 *   否则落本机 sqlite 文件（`createSqliteD1`）——本地单跑语义不变。两套迁移目录各自记账：
 *   `migrations/calendar`（SQLite 形态）、`migrations/calendar-pg`（PostgreSQL 形态），
 *   账本 `calendar_migrations`，按文件名跳过，重复应用幂等；
 * - `ctx` → host 注入的最小执行上下文；
 * - 反连拨号成功后 host 把实例 id 写进 moduleEnv.MODULE_ID（与 CF installer vars 同名同义，
 *   契约 modules.md §8：实例 id 由握手下发，模块不硬编码）；进程 env 的 MODULE_ID 只是预置覆盖，
 *   没有也不拦启动——业务侧从 moduleEnv 读注入值（无 id 不锁 aud，验签接口 503，SDK 契约）。
 *   本地裸跑试玩想锁 id 时显式 `MODULE_ID=calendar node dist/main.js`。
 *
 * 页面：包内 assets/（frontend 的 vite 产物，index.html 直下）由 static.ts 服务，
 * 挂在业务路由之前——自托管的 iframe 打根路径要拿到页面，不是 404。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startDialHome } from '@unself/sdk/host';
import { applyModuleMigrations, readModuleMigrations } from '@unself/sdk/host/migrations';
import { createPostgresD1 } from '@unself/sdk/host/pg';
import { createSqliteD1 } from '@unself/sdk/host/sqlite';

import app from './index.js';
import type { Bindings } from './auth.js';
import { serveAssetsFrom } from './static.js';

// 包根（src/main.ts 与 dist/main.js 都是一级文件，一层 .. 即包根）。
// 不用 new URL：workers-types 与 node:url 的 URL 声明不同源，只能走 dirname + join。
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const envFile = join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

// ---- 实例 id：env 预置可选（装配器形态）；缺省时由握手下发进 moduleEnv，不拦启动 ----
const moduleId = process.env.MODULE_ID?.trim() ?? '';

// 清单随包分发（files 含 manifest.json，构建期已过 ModuleManifestSchema 校验）——包根那一份就是
// 唯一真相位置（#426，不再有 dist 副本）。发布包缺它属发布事故，直接报错退出，不静默自降。
// 这里只取 version 供就绪日志，整份对象原样交给 host 自报。
function readManifestJson(): { version?: string } {
  const manifestPath = join(ROOT, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`清单缺失（${manifestPath}）：先 pnpm run build 再启动`);
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string };
}
const manifest = readManifestJson();

// ---- 数据面：两套迁移目录（落点随 core 走）+ 可切换的 `env.DB` 门面 ----
const SQLITE_MIGRATIONS_DIR = join(ROOT, 'migrations', 'calendar');
const POSTGRES_MIGRATIONS_DIR = join(ROOT, 'migrations', 'calendar-pg');

/** 等平台库开通信号的上限（毫秒）：core 不可达/上报失败时 `provisioned()` 不兑现，模块不能因此卡住启动。 */
const PROVISION_TIMEOUT_MS = Number(process.env.UNSELF_PROVISION_TIMEOUT_MS ?? 10_000);

/** host 注入进 `env.DB` 的最薄面（业务代码只用到这三件事）。 */
interface DbBinding {
  prepare(sql: string): unknown;
  batch(statements: readonly unknown[]): Promise<unknown>;
  exec(sql: string): Promise<unknown>;
  /** 方言标记（core/sdk 的两个适配器都有）：业务侧据此选方言限定函数（见 events/query.ts）。 */
  readonly dialect?: 'sqlite' | 'postgres';
}

/**
 * `env.DB` 门面：`moduleEnv.bindings` 在启动时被 host 浅拷贝进 env（值是这里传的对象本身），
 * 所以换成 PG 时只要把门面的目标换掉，业务代码手里的 `env.DB` 不用变。
 */
function createSwitchableDb(initial: DbBinding) {
  let active: DbBinding = initial;
  return {
    prepare: (sql: string) => active.prepare(sql),
    batch: (statements: readonly unknown[]) => active.batch(statements),
    exec: (sql: string) => active.exec(sql),
    /** 切换到 PG 后这里必须跟着变：业务 SQL 是每次请求现算的，读的是当下的目标。 */
    get dialect() {
      return active.dialect;
    },
    use(next: DbBinding) {
      active = next;
    },
  };
}

/** 自带 sqlite 库文件：容器里用 `UNSELF_MODULE_DB_PATH` 指到挂载卷。 */
const dbPath = resolve(
  process.env.UNSELF_MODULE_DB_PATH ??
    join(homedir(), '.unself', 'modules', `calendar${moduleId ? `-${moduleId}` : ''}.sqlite`),
);

async function openSqliteStore() {
  await mkdir(dirname(dbPath), { recursive: true });
  const store = createSqliteD1({ path: dbPath });
  const report = await applyModuleMigrations(
    store.db,
    'calendar',
    await readModuleMigrations(SQLITE_MIGRATIONS_DIR),
  );
  console.log(
    `calendar 迁移就绪：应用 ${report.applied.length} / 跳过 ${report.skipped.length}（${dbPath}）`,
  );
  return store;
}

/** 打开 core 下发的 PG 专属库并跑 PostgreSQL 形态迁移（search_path 由 core 的连接串给出）。 */
async function openPostgresStore(dsn: string) {
  const store = createPostgresD1({ dsn });
  const report = await applyModuleMigrations(
    store.db,
    'calendar',
    await readModuleMigrations(POSTGRES_MIGRATIONS_DIR),
  );
  console.log(
    `calendar 模块库就绪：core 专属 schema（postgres；迁移 应用 ${report.applied.length} / 跳过 ${report.skipped.length}）`,
  );
  return store;
}

/** 显式注入的连接串优先（`MODULE_DB_DSN` 直接写在 env 里时不必等握手）。 */
const explicitDsn = (process.env.MODULE_DB_DSN ?? '').trim();
const sqliteStore = explicitDsn ? null : await openSqliteStore();
const postgresStore = explicitDsn ? await openPostgresStore(explicitDsn) : null;

const db = createSwitchableDb((postgresStore ?? sqliteStore)!.db as DbBinding);

// 页面：assets/ 下的静态文件 + 单页回退。目录缺失不拦启动——接口照常，只是没有页面。
const assetsDir = join(ROOT, 'assets');
if (!existsSync(join(assetsDir, 'index.html'))) {
  console.warn(
    `未找到前端页面（${assetsDir}）：接口照常，但打开页面会落回占位页。` +
      '先构建前端：pnpm --filter @unself/calendar-frontend run build',
  );
}
const serveAssets = serveAssetsFrom(assetsDir);

// 反连态：CORE_JWKS_JSON 缺失时每个请求用建连下发的公钥补上（SDK 浏览器资产在自部署形态由
// host 自供，CF 形态由装配资产拦截——模块不自带副本）。
const handle = startDialHome({
  // 页面请求先于业务路由；/api/*、/life/* 不被认领，落回下面的 Hono app
  handler: async (request, env, ctx) => {
    const page = await serveAssets(request);
    if (page) return page;

    const jwks = handle.coreJwks();
    const requestEnv = {
      ...env,
      ...(env.CORE_JWKS_JSON || !jwks ? {} : { CORE_JWKS_JSON: JSON.stringify(jwks) }),
    };
    return app.fetch(request, requestEnv as Bindings, ctx as ExecutionContext);
  },
  moduleEnv: { bindings: { DB: db, ...(moduleId ? { MODULE_ID: moduleId } : {}) } },
  manifest,
});

/** 平台库开通信号：超时按「还没开通」处理，启动不阻塞。 */
async function waitProvisionedDsn(
  dial: ReturnType<typeof startDialHome>,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((done) => {
    timer = setTimeout(() => done(null), PROVISION_TIMEOUT_MS);
  });
  try {
    const provisioned = await Promise.race([dial.provisioned(), timeout]);
    return provisioned?.dbDsn?.trim() || null;
  } catch (error) {
    console.warn(
      `calendar: 平台库开通信号失败（${String((error as Error)?.message || error)}），按自带 sqlite 单跑`,
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

if (!postgresStore) {
  const provisionedDsn = await waitProvisionedDsn(handle);
  if (provisionedDsn) {
    try {
      const provisionedStore = await openPostgresStore(provisionedDsn);
      db.use(provisionedStore.db as DbBinding);
      sqliteStore?.close();
      console.log('calendar 已切到 core 下发的专属 PG schema（自带 sqlite 库已关闭，文件保留）');
    } catch (error) {
      console.warn(
        `calendar: 平台库连接失败（${String((error as Error)?.message || error)}），继续用自带 sqlite`,
      );
    }
  } else {
    console.log(
      'calendar 使用自带 sqlite 库（未拿到平台库 DSN：无 core 配置 / core 为 sqlite 后端 / 上报未成功）',
    );
  }
}

const addr = handle.addr();
console.log(
  `calendar 模块已就绪：${addr ? `http://${addr}/` : '（监听中）'}${moduleId ? `（实例 ${moduleId}，` : '（实例 id 待握手下发，'}manifest v${manifest?.version ?? '?'}）`,
);
if (process.env.UNSELF_CORE_URL && process.env.UNSELF_MODULE_KEY) {
  console.log(`已开始反连 ${process.env.UNSELF_CORE_URL}（实例 ${moduleId}）`);
} else {
  console.log('未配置 UNSELF_CORE_URL / UNSELF_MODULE_KEY：只跑本地 HTTP，不拨号');
}

const shutdown = () => {
  handle.stop();
  sqliteStore?.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
