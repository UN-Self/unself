// SPDX-License-Identifier: AGPL-3.0-only
/**
 * docs 模块 node 入口（#358 T1）：node:sqlite 建 executor → 启动跑迁移 → 装配 app →
 * 三行调用 @unself/sdk/host 反连 core。通用机器（HTTP 宿主、dial-home、manifest 自报）
 * 全在 sdk，此处零协议代码。
 *
 * 进程环境变量（宿主只认进程 env、不读 .env 文件；文件加载交给调用方）：
 * - `UNSELF_CORE_URL` / `UNSELF_MODULE_KEY`：齐备才拨号；缺任一 = 只跑本地 HTTP
 * - 公钥（T0 下发通道，契约 modules.md §8 身份）：反连拨号成功后由 host 随
 *   connect-manifest 响应自动取回，经 `handle.coreJwks()` 读取——不填任何变量即可验签；
 *   env 显式给了 `CORE_JWKS_JSON` 时以它为准（覆盖下发，换钥过渡 / 自建地址形态用）。
 *   两路都没有 = 带 token 的 /api/docs、/life/* 请求回 503 `jwks_unavailable`（不带 token 仍是 401）；
 *   env 有值但不是合法公钥集（JSON 坏、没有 keys、任一键残缺）则直接起不来——否则运行期每个请求
 *   都会被当成「令牌无效」回 401，把配置错误伪装成用户问题。
 * - `DOCS_DB_PATH`：SQLite 文件路径，默认 `data/docs.sqlite`（相对包根）
 * - `UNSELF_MODULE_ADDR`：本地监听地址（sdk/host 认领）
 *
 * 页面：包内 assets/（前端构建产物）由 static.ts 服务，挂在业务路由之前。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLocalJWKSet } from 'jose';

import { verifyModuleToken } from '@unself/sdk';
import { startDialHome, type StartDialHomeOptions } from '@unself/sdk/host';

import { createDocsApp } from './app';
import type { TokenVerifier } from './auth/bearer';
import { createSqliteExecutor } from './d1-sqlite';
import { createHealthApp } from './health';
import { createLifeApp } from './life';
import { loadModuleManifest } from './manifest';
import { applyDocsMigrations } from './migrations';
import { serveAssetsFrom } from './static';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * 由注入的 JWKS 建验签器；入参为 null 返回 null（装配层据此回 503，不冒充 401）。
 * 有值就在启动现场把它建成密钥集：JSON 坏 / 形状不对 / keys 为空 / 任一键残缺都抛错，
 * 进程起不来。否则运行期每个请求都会被当成「令牌无效」回 401，把配置错误伪装成用户问题。
 */
function createVerifier(jwks: unknown, audience: string): TokenVerifier | null {
  if (jwks === null || jwks === undefined) return null;
  const record = jwks as { keys?: unknown };
  const keys = record.keys;
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error('core 公钥不是合法的 JWKS：缺少非空的 keys 数组');
  }
  keys.forEach((key: unknown, index) => assertUsableKey(key, index));
  createLocalJWKSet(jwks as Parameters<typeof createLocalJWKSet>[0]);
  const coreJwksJson = JSON.stringify(jwks);
  return (token) => verifyModuleToken(token, { coreJwksJson, audience });
}

/**
 * 逐键检查形状。jose 建密钥集时只看 `keys` 是不是对象数组，`{"keys":[{}]}` 要到验签才失败，
 * 所以在这里把残缺的键挡在启动现场。每种密钥类型给出它必然带的坐标字段。
 */
function assertUsableKey(key: unknown, index: number): void {
  const fail = (reason: string): never => {
    throw new Error(`core 公钥不是合法的 JWKS：keys[${index}] ${reason}`);
  };
  if (typeof key !== 'object' || key === null) fail('不是对象');
  const record = key as Record<string, unknown>;
  const kty = record.kty;
  if (typeof kty !== 'string' || kty === '') return fail('缺少 kty');
  const required: Readonly<Record<string, readonly string[]>> = {
    EC: ['x', 'y'],
    OKP: ['x'],
    RSA: ['n', 'e'],
  };
  for (const field of required[kty] ?? []) {
    const value = record[field];
    if (typeof value !== 'string' || value === '') fail(`缺少 ${field}`);
  }
}

const manifest = await loadModuleManifest();

// ---- 实例 id（§8 契约：模块不硬编码 id，注册时定死）----
// 反连态由 host 握手交付（随 connect-manifest 响应，与公钥同一次往返）；
// 本地裸跑（不拨号）无下发通道 → 保持 null，请求回 503，不回退 manifest.id（那是默认名不是实例身份）。
const moduleIdBox: { get: () => string | null; set: (id: string | null) => void } = (() => {
  let current: string | null = null;
  return { get: () => current, set: (id: string | null) => { current = id; } };
})();

// ---- 公钥取值：env 显式值优先（覆盖下发），否则等反连建连后 host 交付（T0）----
// env 有值：启动现场建验签器，坏值即退（与原口径一致）。
// env 无值：先不建验签器（请求回 503），startDialHome 建连取到公钥后再装配——
// manifest 自报在 ready 帧后立即发生，公钥到位只晚几百毫秒，不占额外请求。
const envJwksText = process.env.CORE_JWKS_JSON?.trim();
const envJwks = envJwksText ? (JSON.parse(envJwksText) as unknown) : null;
// 验签器装在可变引用里：env 显式值启动即装配；否则等反连建连下发后由下方轮询回填。
// 应用与生命周期拿的是这个盒子的只读视图（getter），回填后新请求立即生效。
const verifierBox: { get: () => TokenVerifier | null; set: (v: TokenVerifier | null) => void } = (() => {
  // env 无 MODULE_ID：先不建验签器（本地裸跑/未握手时 id 未定），等 host 交付 id 后再装配。
  const envModuleId = process.env.MODULE_ID?.trim() || null;
  let current = envModuleId ? createVerifier(envJwks, envModuleId) : null;
  if (current !== null) {
    console.log('公钥来源：env CORE_JWKS_JSON（覆盖建连下发）');
  } else {
    console.warn('env 无 CORE_JWKS_JSON：等待反连建连下发公钥；到位前带 token 的请求回 503 jwks_unavailable');
  }
  return {
    get: () => current,
    set(next: TokenVerifier | null) {
      current = next;
    },
  };
})();


// ---- 数据面：建库文件 → 迁移（独立账本 unself_migrations_docs）----
const dbPath = resolve(PACKAGE_ROOT, process.env.DOCS_DB_PATH ?? 'data/docs.sqlite');
mkdirSync(dirname(dbPath), { recursive: true });
// 一个库文件只给一个进程用；忙等待只是兜住「上一个进程还没完全退出」的瞬间，不是支持多进程共写
const sqlite = new DatabaseSync(dbPath, { timeout: 5000 });
const outcome = await applyDocsMigrations(createSqliteExecutor(sqlite));
console.log(`docs 迁移就绪：新增 ${outcome.applied.length}，已跳过 ${outcome.skipped.length}（${dbPath}）`);

// ---- 应用装配：健康检查 + 生命周期 + 业务路由，同一个 Hono ----
const app = createDocsApp({ verifierSource: verifierBox.get, db: createSqliteExecutor(sqlite) });
app.route('/', createHealthApp({ version: manifest?.version }));
app.route('/', createLifeApp({ verifierSource: verifierBox.get, db: createSqliteExecutor(sqlite), moduleIdSource: moduleIdBox.get }));

// 页面请求（assets/ 下的静态文件 + 单页回退）先于业务路由；/api/*、/life/* 不被认领，落回 Hono
const assetsDir = join(PACKAGE_ROOT, 'assets');
if (!existsSync(join(assetsDir, 'index.html'))) {
  console.warn(
    `未找到前端页面（${assetsDir}）：接口照常，但打开页面会是 404。` +
      '先构建前端：pnpm --filter @unself/module-docs-frontend run build',
  );
}
const serveAssets = serveAssetsFrom(assetsDir);
const handler = async (request: Request): Promise<Response> =>
  (await serveAssets(request)) ?? app.fetch(request);

const handle = startDialHome({ handler, manifest } as StartDialHomeOptions);

// T0：反连建连成功后 host 交付公钥与实例 id（同一响应，§8 契约「host 负责交给模块」）。
// env 显式 MODULE_ID 时 id 启动即定，公钥到位即装配；无 env 则两者都等下发，到位后一并装配。
// 只轮询到装配成功为止；一直取不到（如只跑本地 HTTP 不拨号）则保持 503 口径。
void (async () => {
  for (;;) {
    const ready = verifierBox.get() !== null && moduleIdBox.get() !== null;
    if (ready) return;
    const delivered = handle.coreJwks();
    const deliveredId = handle.moduleId();
    if (deliveredId) moduleIdBox.set(deliveredId);
    if (delivered !== null && delivered !== undefined && moduleIdBox.get() !== null) {
      try {
        const v = createVerifier(delivered, moduleIdBox.get()!);
        if (v !== null && verifierBox.get() === null) {
          verifierBox.set(v);
          console.log(`公钥与实例 id 来源：反连建连下发（T0，id=${moduleIdBox.get()}）`);
        }
      } catch (error) {
        console.warn(`建连下发的公钥不可用：${error instanceof Error ? error.message : String(error)}；保持 503，等下次重连`);
        return;
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
})();

/** 监听是异步完成的：addr() 到手后再打就绪日志（否则永远打出「监听中」）。 */
function logReady(): void {
  const addr = handle.addr();
  if (addr === null) {
    setImmediate(logReady);
    return;
  }
  console.log(`docs 模块已就绪：http://${addr}/（${moduleIdBox.get() ?? manifest?.id ?? 'docs'} v${manifest?.version ?? '?'}，数据落 self）`);
  if (process.env.UNSELF_CORE_URL && process.env.UNSELF_MODULE_KEY) {
    console.log(`已开始反连 ${process.env.UNSELF_CORE_URL}`);
  } else {
    console.log('未配置 UNSELF_CORE_URL / UNSELF_MODULE_KEY：只跑本地 HTTP，不拨号');
  }
}
logReady();

const shutdown = () => {
  handle.stop();
  sqlite.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
