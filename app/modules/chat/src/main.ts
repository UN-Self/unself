// SPDX-License-Identifier: AGPL-3.0-only
/**
 * chat 的 node 入口（#382 轨道 D 自部署形态 / #422 平台库落点）。
 *
 * CF 部署走 `worker/src/index.js` 的 `export default { fetch, scheduled }`，env 由平台
 * 注入（D1 / KV / 三个 DO）。自部署时同一份业务代码由这里启动，缺的三样由
 * `@unself/sdk/host` 补齐：
 *
 * - `env.DB` → D1 形状绑定。按部署环境二选一（docs/modules.md §4.2「落点随 core 走」）：
 *   握手拿到平台库 DSN（`MODULE_DB_DSN`）就用 `createPostgresD1`（core 开的专属 schema），
 *   否则落本机 sqlite 文件（`createSqliteD1`）——本地单跑语义不变；
 * - `CHANNEL_ROOM` / `USER_INBOX` / `SCHEDULER` → DO 替身（`moduleEnv.durableObjects`）；
 * - `ctx` → host 注入的最小执行上下文。
 *
 * 页面：包内 `assets/frontend/`（前端构建产物）由 `static.ts` 服务，挂在业务路由之前——
 * 自部署实例打开 `/` 就是 chat 页面，不再是模块自己的 404。
 *
 * 业务代码一行不改：`worker/src/*` 在两边的差别只有「谁往 env 里塞东西」。chat 的 SQL 落在
 * SQLite / PG 公共子集上（`worker/src/sql-compat.js` 收口时间戳、JSON 数组成员判断、唯一冲突），
 * 所以同一个 `env.DB` 换绑即可，不需要按方言写两套业务代码。
 *
 * **模块自己的迁移自己跑**：D1 上由装配器代跑，自部署时库在本机/本模块 schema，属模块自治范围。
 * sqlite 用 `migrations/chat`（上游 schema 的 SQLite 形态），PG 用 `migrations/chat-pg`
 * （同表、同索引、同触发器的 PostgreSQL 形态）。记账表 `<模块>_migrations`，按文件名跳过；
 * 两套文件各自独立记账（AGENTS.md：多模块共用库时各自独立账本，否则同名迁移会被跳过）。
 *
 * **平台库是「开通后可切换」的**：DSN 只能随首次 connect-manifest 握手拿到，而握手要先把
 * 本地 HTTP 服务起起来。所以 `env.DB` 是一个薄门面：先坐 sqlite 保证本地单跑立刻可用，
 * 开通信号兑现后换成 PG 绑定（启动期没有业务流量，切换窗口不承接请求语义）。
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { manifestFromYamlText } from '@unself/sdk';
import { startDialHome, type DurableObjectNamespaceLike } from '@unself/sdk/host';
import { createPostgresD1 } from '@unself/sdk/host/pg';
import { createSqliteD1 } from '@unself/sdk/host/sqlite';
import { applyModuleMigrations, readModuleMigrations } from '@unself/sdk/host/migrations';

import app, { ChannelRoom, Scheduler, UserInbox } from '../worker/src/index.js';
import { serveAssetsFrom } from './static';

/** 包根（src/main.ts 与 dist/main.js 都是一级文件，一层 .. 即包根）。 */
const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** sqlite 库文件：默认落包内 `.data/`，容器里用 `UNSELF_MODULE_DB` 指到挂载卷。 */
const DB_PATH = process.env.UNSELF_MODULE_DB ?? join(ROOT, '.data/chat.db');

/** 两套迁移目录：sqlite 形态供自带库/本地单跑，PG 形态供 core 下发的专属 schema。 */
const SQLITE_MIGRATIONS_DIR = join(ROOT, 'migrations/chat');
const POSTGRES_MIGRATIONS_DIR = join(ROOT, 'migrations/chat-pg');

/**
 * 等平台库开通信号的上限（毫秒）：core 不可达或上报失败时 `provisioned()` 会一直悬着
 * （sdk 不猜平台后端，见其类型注释），模块不能因此卡住启动——到点按 sqlite 单跑。
 */
const PROVISION_TIMEOUT_MS = Number(process.env.UNSELF_PROVISION_TIMEOUT_MS ?? 10_000);

/** host 注入进 `env.DB` 的最薄面（业务代码只用到这三件事）。 */
interface DbBinding {
  prepare(sql: string): unknown;
  batch(statements: readonly unknown[]): Promise<unknown>;
  exec(sql: string): Promise<unknown>;
}

/**
 * `env.DB` 门面：`moduleEnv.bindings` 由 host 在启动时浅拷贝进 env（值是我们传的对象本身），
 * 所以换成 PG 时只要把门面的目标换掉，业务代码手里的 `env.DB` 不用变。
 */
function createSwitchableDb(initial: DbBinding) {
  let active: DbBinding = initial;
  return {
    prepare: (sql: string) => active.prepare(sql),
    batch: (statements: readonly unknown[]) => active.batch(statements),
    exec: (sql: string) => active.exec(sql),
    /** 当前落点（日志/诊断用）。 */
    is: (binding: DbBinding) => active === binding,
    use(next: DbBinding) {
      active = next;
    },
  };
}

/** 打开自带 sqlite 并跑 SQLite 形态迁移（行为与 #382 自部署形态一致）。 */
async function openSqliteStore() {
  await mkdir(dirname(DB_PATH), { recursive: true });
  const store = createSqliteD1({ path: DB_PATH });
  const migrations = await applyModuleMigrations(
    store.db,
    'chat',
    await readModuleMigrations(SQLITE_MIGRATIONS_DIR),
  );
  console.log(
    `chat 模块库就绪：${DB_PATH}（sqlite；迁移 应用 ${migrations.applied.length} / 跳过 ${migrations.skipped.length}）`,
  );
  return store;
}

/**
 * 打开 core 下发的 PG 专属库并跑 PostgreSQL 形态迁移。
 * DSN 指向模块专属 schema（search_path 由 core 侧的连接串给出，模块不拼 schema 名）。
 */
async function openPostgresStore(dsn: string) {
  const store = createPostgresD1({ dsn });
  const migrations = await applyModuleMigrations(
    store.db,
    'chat',
    await readModuleMigrations(POSTGRES_MIGRATIONS_DIR),
  );
  console.log(
    `chat 模块库就绪：core 专属 schema（postgres；迁移 应用 ${migrations.applied.length} / 跳过 ${migrations.skipped.length}）`,
  );
  return store;
}

/** 平台库开通信号：超时按「还没开通」处理，启动不阻塞。 */
async function waitProvisionedDsn(
  handle: ReturnType<typeof startDialHome>,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PROVISION_TIMEOUT_MS);
  });
  try {
    const provisioned = await Promise.race([handle.provisioned(), timeout]);
    return provisioned?.dbDsn?.trim() || null;
  } catch (error) {
    console.warn(`chat: 平台库开通信号失败（${String((error as Error)?.message || error)}），按自带 sqlite 单跑`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 显式注入的连接串优先（`MODULE_DB_DSN` 直接写在 env 里时不必等握手）。 */
const explicitDsn = (process.env.MODULE_DB_DSN ?? '').trim();
const sqliteStore = explicitDsn ? null : await openSqliteStore();
let sqliteClosed = false;
const postgresStore = explicitDsn ? await openPostgresStore(explicitDsn) : null;

const db = createSwitchableDb((postgresStore ?? sqliteStore)!.db as DbBinding);

const manifest = await readPackageManifest();

async function readPackageManifest(): Promise<unknown> {
  // 源码形态：包根 manifest.yaml（YAML）；发布包（npm tgz / Docker 镜像）：dist/manifest.json
  // （JSON，构建时已过 schema 校验——两种落位同一份清单，#426 包格式的两形态读写位）。
  try {
    return manifestFromYamlText(await readFile(join(ROOT, 'manifest.yaml'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return JSON.parse(await readFile(join(ROOT, 'dist/manifest.json'), 'utf8'));
  }
}

// 页面请求（assets/frontend 下的静态文件 + 单页回退）先于业务路由；/api/* 不被认领，落回 Hono
const assetsDir = join(ROOT, 'assets/frontend');
if (!existsSync(join(assetsDir, 'index.html'))) {
  console.warn(
    `未找到前端页面（${assetsDir}）：接口照常，但打开页面会是 404。` +
      '先构建前端：pnpm --filter @unself/module-chat-frontend run build',
  );
}
const serveAssets = serveAssetsFrom(assetsDir);

const handle = startDialHome({
  // Hono 的 fetch(request, env, executionCtx) 与 CF 形状一致；env/ctx 由 host 注入。
  // 静态层先认领页面请求，未认领（含 /api/*）才进 Hono；验签面用的 CORE_JWKS_JSON
  // 由 host 随建连写进共享 env（与 CF 装配态 vars 同义，DO 侧验签面也读它）。
  // 入口处再以 coreJwks() 实时值补齐，避免换钥后 env 里的旧串滞后。
  handler: async (request, env, ctx) => {
    const page = await serveAssets(request);
    if (page) return page;
    const jwks = handle.coreJwks();
    const requestEnv = {
      ...env,
      ...((env as Record<string, unknown>).CORE_JWKS_JSON || !jwks
        ? {}
        : { CORE_JWKS_JSON: JSON.stringify(jwks) }),
    };
    return app.fetch(request, requestEnv, ctx);
  },
  // 带上清单：connect-manifest 响应除了 id / jwks 还会下发平台库 DSN（#422 契约）。
  manifest,
  moduleEnv: {
    bindings: { DB: db },
    durableObjects: {
      CHANNEL_ROOM: ChannelRoom,
      USER_INBOX: UserInbox,
      SCHEDULER: Scheduler,
    },
  },
});

/**
 * 平台库切换（自部署 + core 是 PG 后端时）：DSN 到手 → 开 PG、跑 PG 迁移、把 env.DB 换过去。
 * 没拿到（无 core、core 是 sqlite 后端、上报没成功）就保持自带 sqlite。
 */
let activePostgres = postgresStore;
if (!explicitDsn) {
  const provisionedDsn = await waitProvisionedDsn(handle);
  if (provisionedDsn) {
    try {
      activePostgres = await openPostgresStore(provisionedDsn);
      db.use(activePostgres.db as DbBinding);
      sqliteStore?.close();
      sqliteClosed = true;
      console.log('chat 已切到 core 下发的专属 PG schema（自带 sqlite 库已关闭，文件保留）');
    } catch (error) {
      console.warn(
        `chat: 平台库连接失败（${String((error as Error)?.message || error)}），继续用自带 sqlite`,
      );
    }
  } else {
    console.log('chat 使用自带 sqlite 库（未拿到平台库 DSN：无 core 配置 / core 为 sqlite 后端 / 上报未成功）');
  }
}

/**
 * 把 GC 闹钟挂上（一次性、幂等）：CF 上 `Scheduler.fetch` 由健康检查/安装器触发，
 * 自部署时没人触发它，不挂闹钟就等于 GC 永远不跑。`Scheduler` 自己会算
 * 「下一个 UTC 03:00」并在每次 `alarm()` 后重排。
 */
const scheduler = handle.env.SCHEDULER as DurableObjectNamespaceLike | undefined;
if (scheduler) {
  await scheduler.get(scheduler.idFromName('gc')).fetch('https://scheduler.internal/');
}

/** 等本地 HTTP 真的 listen 上（host 的 `startDialHome` 是同步返回，地址稍后才可用）。 */
async function waitAddr(handle: ReturnType<typeof startDialHome>, timeoutMs = 2_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const addr = handle.addr();
    if (addr) return addr;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

const addr = await waitAddr(handle);
console.log(`chat 模块已就绪：${addr ? `http://${addr}/` : '（监听地址未在 2s 内就绪）'}`);
if (process.env.UNSELF_CORE_URL && process.env.UNSELF_MODULE_KEY) {
  console.log(`已开始反连 ${process.env.UNSELF_CORE_URL}`);
} else {
  console.log('未配置 UNSELF_CORE_URL / UNSELF_MODULE_KEY：只跑本地 HTTP，不拨号');
}

const shutdown = () => {
  handle.stop();
  // 切 PG 后 sqlite 已关过（见上面平台库切换）：再 close 会 ERR_INVALID_STATE，滚动更新旧任务直接崩。
  if (!sqliteClosed) sqliteStore?.close();
  void activePostgres?.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
