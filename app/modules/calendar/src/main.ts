// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { createSqliteD1, readModuleMigrations, applyModuleMigrations, startDialHome } from '@unself/sdk/host';

import app from './index.js';
import { loadModuleManifest } from './manifest.js';
import type { Bindings } from './index.js';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const moduleId = process.env.MODULE_ID ?? 'calendar';
if (!/^[a-z][a-z0-9-]+$/.test(moduleId)) {
  throw new Error(`MODULE_ID is invalid: ${moduleId}`);
}
const manifest = await loadModuleManifest();

const dbPath = resolve(
  process.env.UNSELF_MODULE_DB_PATH ?? join(homedir(), '.unself', 'modules', `${moduleId}.sqlite`),
);
await mkdir(dirname(dbPath), { recursive: true });
const sqlite = createSqliteD1({ path: dbPath });
const migrations = await readModuleMigrations(
  fileURLToPath(new URL('../migrations/calendar/', import.meta.url)),
);
const migrationReport = await applyModuleMigrations(sqlite.db, moduleId.replaceAll('-', '_'), migrations);
console.log(`calendar migrations: applied=${migrationReport.applied.length}, skipped=${migrationReport.skipped.length}`);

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
  `calendar 模块已就绪：${addr ? `http://${addr}/` : '（监听中）'}${manifest ? `（manifest v${manifest.version}）` : '（无 manifest，不自报）'}`
);
if (process.env.UNSELF_CORE_URL && process.env.UNSELF_MODULE_KEY) {
  console.log(`已开始反连 ${process.env.UNSELF_CORE_URL}（实例 ${moduleId}）`);
} else {
  console.log('未配置 UNSELF_CORE_URL / UNSELF_MODULE_KEY：只跑本地 HTTP，不拨号');
}

const shutdown = () => {
  handle.stop();
  sqlite.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
