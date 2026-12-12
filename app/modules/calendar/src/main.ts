// SPDX-License-Identifier: AGPL-3.0-only
/**
 * calendar 的 node 入口（#364/#361 Docker/npm 分发形态；发布走 package.json bin）。
 *
 * 同一份业务代码（src/index.ts）两边共用，差别只有「谁往 env 里塞东西」：
 * CF 装配态由平台注入 D1/JWKS/vars；自部署态由 @unself/sdk/host 补齐：
 *
 * - `env.DB` → sqlite 文件上的 D1 形状绑定（createSqliteD1），迁移用 sdk 的按文件名记账
 *   （账本 calendar_migrations，与测试 applyMigrations 建出的表同 DDL，重复应用幂等）；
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
import { createSqliteD1 } from '@unself/sdk/host/sqlite';
import { applyModuleMigrations, readModuleMigrations } from '@unself/sdk/host/migrations';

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

// ---- 数据面：建库文件 → 迁移（独立账本 calendar_migrations）----
const dbPath = resolve(
  process.env.UNSELF_MODULE_DB_PATH ??
    join(homedir(), '.unself', 'modules', `calendar${moduleId ? `-${moduleId}` : ''}.sqlite`),
);
await mkdir(dirname(dbPath), { recursive: true });
const sqlite = createSqliteD1({ path: dbPath });
const migrationReport = await applyModuleMigrations(
  sqlite.db,
  'calendar',
  await readModuleMigrations(join(ROOT, 'migrations', 'calendar')),
);
console.log(
  `calendar 迁移就绪：应用 ${migrationReport.applied.length} / 跳过 ${migrationReport.skipped.length}（${dbPath}）`,
);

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
let handle: ReturnType<typeof startDialHome> | undefined;
handle = startDialHome({
  // 页面请求先于业务路由；/api/*、/life/* 不被认领，落回下面的 Hono app
  handler: async (request, env, ctx) => {
    const page = await serveAssets(request);
    if (page) return page;

    const jwks = handle?.coreJwks();
    const requestEnv = {
      ...env,
      ...(env.CORE_JWKS_JSON || !jwks ? {} : { CORE_JWKS_JSON: JSON.stringify(jwks) }),
    };
    return app.fetch(request, requestEnv as Bindings, ctx as ExecutionContext);
  },
  moduleEnv: { bindings: { DB: sqlite.db, ...(moduleId ? { MODULE_ID: moduleId } : {}) } },
  manifest,
});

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
  handle?.stop();
  sqlite.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
