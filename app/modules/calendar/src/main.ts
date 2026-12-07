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
 * - 反连拨号成功后 host 把实例 id 写进 moduleEnv.MODULE_ID（与 CF installer vars 同名同义），
 *   公钥随 connect-manifest 响应交付，请求期由 handle.coreJwks() 转进 env.CORE_JWKS_JSON。
 *
 * 实例 id fail-closed（契约 modules.md §8 模块不得硬编码 id）：进程 env 没有 MODULE_ID
 * 直接退出，不做任何默认回退——本地裸跑试玩请显式 `MODULE_ID=calendar node dist/main.js`。
 * 容器里由 .env / compose environment 注入。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyModuleMigrations,
  createSqliteD1,
  readModuleMigrations,
  startDialHome,
} from '@unself/sdk/host';

import app from './index.js';
import type { Bindings } from './auth.js';

// 包根（src/main.ts 与 dist/main.js 都是一级文件，一层 .. 即包根）。
// 不用 new URL：workers-types 与 node:url 的 URL 声明不同源，只能走 dirname + join。
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const envFile = join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

// ---- 实例 id：缺 = 部署不完整，启动即报错退出，不回退默认名 ----
const moduleId = process.env.MODULE_ID?.trim() ?? '';
if (moduleId === '') {
  throw new Error(
    'MODULE_ID is not provisioned: 实例 id 由装配器/握手注入（契约 modules.md §8），本地试玩请显式设置，如 MODULE_ID=calendar node dist/main.js',
  );
}

// 清单随包分发（files 含 dist，构建期已过 ModuleManifestSchema 校验）；发布包缺副本属发布事故，
// 直接报错退出，不静默自降。这里只取 version 供就绪日志，整份对象原样交给 host 自报。
function readManifestJson(): { version?: string } {
  const manifestPath = join(ROOT, 'dist', 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`manifest 副本缺失（${manifestPath}）：先 pnpm run build 再启动`);
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string };
}
const manifest = readManifestJson();

// ---- 数据面：建库文件 → 迁移（独立账本 calendar_migrations）----
const dbPath = resolve(
  process.env.UNSELF_MODULE_DB_PATH ?? join(homedir(), '.unself', 'modules', `${moduleId}.sqlite`),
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

// 反连态：CORE_JWKS_JSON 缺失时每个请求用建连下发的公钥补上（SDK 浏览器资产在自部署形态由
// host 自供，CF 形态由装配资产拦截——模块不自带副本）。
let handle: ReturnType<typeof startDialHome> | undefined;
handle = startDialHome({
  handler: (request, env, ctx) => {
    const jwks = handle?.coreJwks();
    const requestEnv = {
      ...env,
      ...(env.CORE_JWKS_JSON || !jwks ? {} : { CORE_JWKS_JSON: JSON.stringify(jwks) }),
    };
    return app.fetch(request, requestEnv as Bindings, ctx as ExecutionContext);
  },
  moduleEnv: { bindings: { DB: sqlite.db, MODULE_ID: moduleId } },
  manifest,
});

const addr = handle.addr();
console.log(
  `calendar 模块已就绪：${addr ? `http://${addr}/` : '（监听中）'}（实例 ${moduleId}，manifest v${manifest?.version ?? '?'}）`,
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
