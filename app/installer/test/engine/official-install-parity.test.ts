// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 官方模块「一视同仁」端到端验收（issue #284 B1/B4/B5/B6，决策 #77）：
 * 同一份内容分别以 `npm:`（本地命中）与 `https:`（同内容 tarball）安装，**账户态逐项比对**；
 * 卸载走同一条路径（注册表快照驱动），官方与第三方口径一致、零残留。
 * 断言边界与 steps.test.ts 相同：cf-rest-fake 账户态 + runNineSteps 真实代码路径。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packModuleDir } from '../../src/engine/module-pack';
import { runNineSteps } from '../../src/engine/steps';
import { removeModule } from '../../src/engine/uninstall';
import { sriFromBuffer } from '../../src/engine/sources';
import { makeCfRestFake } from './helpers/cf-rest-fake';
import { makeFakeRepoRoot, workbenchDirOf } from './helpers/fake-repo';
import { RestClient, d1List } from '../../src/engine/rest';
import { findRepoRoot, repoModuleVersion } from '../helpers/repo-root';

const REPO_ROOT = findRepoRoot();
// 工作区 @unself/hello 的当前版本（读模块 package.json，不写死）
const HELLO_VERSION = repoModuleVersion('hello');
const HELLO_SOURCE = `npm:@unself/hello@^${HELLO_VERSION}`;

const FIXED_JWKS = JSON.stringify({
  keys: [
    {
      kty: 'EC',
      crv: 'P-256',
      x: '2zYTVcy0bDXQ7qqeNDB38zsPVvwUkKZ6-m3xA1zwA2U',
      y: 'j8zUPxAyGRUAaHRNYwdU3IW7TSBI1kSrg7RmUhb8lZk',
      kid: 'RDB_5KqpPvLCvU7V6n8r6-xxpSJutKJCWNmyZWesNSg',
      use: 'sig',
      alg: 'ES256',
    },
  ],
});

const SMOKE_OK = {
  smoke: async (b: string, mods: Array<{ id: string; baseUrl: string }>) =>
    [{ name: 'core-api', url: `${b}/api/health`, ok: true, status: 200 }].concat(
      mods.map((m) => ({ name: `module:${m.id}`, url: `${m.baseUrl}/api/health`, ok: true, status: 200 })),
    ) as Array<{ name: string; url: string; ok: boolean; status: number }>,
};

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** 造实例目录：读的部分（core、app/workbench/{src,migrations}）软链进来，写的部分（app/workbench/dist）真建——见 helpers/fake-repo。 */
async function makeRootDir(tag: string): Promise<string> {
  const rootDir = await makeFakeRepoRoot(`unself-284-e2e-${tag}-`);
  tempDirs.push(rootDir);
  return rootDir;
}

/** 注入的壳构建：写最小壳产物到 <rootDir>/app/workbench/dist（不跑真 vite build）。 */

/** 注入的 download：把「同内容 tarball」当成远端产物取回（不联网）。 */
function localTarballFetcher(tarballPath: string) {
  return {
    download: async (i: { url: string; dest: string }) => {
      const bytes = await readFile(tarballPath);
      await mkdir(join(i.dest, '..'), { recursive: true });
      await writeFile(i.dest, bytes);
      return { sri: sriFromBuffer(bytes), size: bytes.byteLength };
    },
  };
}

type Fake = ReturnType<typeof makeCfRestFake>;

async function deploy(input: {
  rootDir: string;
  source: string;
  fake: Fake;
  yes?: boolean;
  preLock?: string;
  fetchers?: Record<string, unknown>;
}): Promise<void> {
  await runNineSteps({
    rootDir: input.rootDir,
    client: new RestClient({ token: 't', fetchImpl: input.fake.fetchImpl }),
    workbenchDir: workbenchDirOf(input.rootDir),
    configOverride: {
      domain: '',
      modules: [{ id: 'hello', source: input.source }],
      storage: { provider: 'r2', bucket: 'unself-storage' },
    },
    ...(input.yes !== false ? { yes: true } : {}),
    ...(input.preLock !== undefined ? { preLock: input.preLock } : {}),
    ...(input.fetchers ? { fetchers: input.fetchers as never } : {}),
    fetchJwks: async () => FIXED_JWKS,
    http: SMOKE_OK,
    reporter: { step: () => {}, log: () => {} },
  });
}

describe('#284 B1/B4：npm 本地命中 与 同内容 tarball 的安装结果逐项一致', () => {
  it('注册表快照 / 路由 / 建表 / 权限投影一致；同 config 重跑零新建零重传', { timeout: 180_000 }, async () => {
    // 同内容 tarball：由 hello 包目录打包（与发布形态同一打包器）
    const packOut = await mkdtemp(join(tmpdir(), 'unself-284-pack-'));
    tempDirs.push(packOut);
    const packed = await packModuleDir({ dir: join(REPO_ROOT, 'app', 'modules', 'hello'), outDir: packOut, npmName: '@unself/hello' });

    const rootA = await makeRootDir('npm');
    const fakeA = makeCfRestFake();
    await deploy({ rootDir: rootA, source: HELLO_SOURCE, fake: fakeA });

    const rootB = await makeRootDir('tgz');
    const fakeB = makeCfRestFake();
    await deploy({
      rootDir: rootB,
      source: 'https://example.invalid/hello-0.2.0.tgz',
      fake: fakeB,
      fetchers: localTarballFetcher(packed.tarballPath),
    });

    // ---- 注册表记录（含 manifest 投影与权限投影）逐项一致 ----
    const rowA = fakeA.state.registry.get('hello');
    const rowB = fakeB.state.registry.get('hello');
    expect(rowA).toBeDefined();
    expect(rowB).toEqual(rowA);
    const manifestA = JSON.parse(rowA!.manifest_json) as Record<string, unknown>;
    expect(manifestA.permissions).toEqual(['storage']);
    expect(manifestA.id).toBe('hello');
    expect(manifestA.version).toBe(HELLO_VERSION);
    // PR #421：快照无 storage/tables（落点随 core 走，不进 manifest）
    expect(manifestA).not.toHaveProperty('storage');
    expect(manifestA).not.toHaveProperty('tables');
    // #349 U9：快照不含地址；地址真值面 = 注册表 entry 列
    expect(manifestA).not.toHaveProperty('entry');
    expect(rowA!.entry).toBe('https://unself-module-hello.test-subdomain.workers.dev/');

    // ---- 路由/子域：workers.dev 形态 = 模块自有子域（无 zone 路由） ----
    expect([...fakeB.state.workersDevEnabled].sort()).toEqual([...fakeA.state.workersDevEnabled].sort());

    // ---- 建表：同一套记账（hello 落 core → 只 core/platform 记账表） ----
    expect([...fakeB.state.ledgerTables].sort()).toEqual([...fakeA.state.ledgerTables].sort());
    expect(fakeA.state.ledgerTables.has('unself_migrations_hello')).toBe(false); // core 落点无模块记账

    // ---- 上传的 Worker 名一致（同一个模块 Worker） ----
    const workersA = fakeA.state.uploads.map((u) => u.worker).sort();
    const workersB = fakeB.state.uploads.map((u) => u.worker).sort();
    expect(workersB).toEqual(workersA);
    expect(workersA).toContain('unself-module-hello');

    // ---- B6：同 config 重跑（用上一次写下的 lock）→ 零新建、零重传（未变资产不重传） ----
    // 稳定态重跑：第 1 跑会把 JWT secret 写下去（核心 Worker 因此多传一次），故从第 2 跑开始比。
    const lockText = await readFile(join(rootA, 'unself.lock'), 'utf8');
    const manifestsBeforeRun2 = fakeA.state.assetManifests.length;
    await deploy({ rootDir: rootA, source: HELLO_SOURCE, fake: fakeA, preLock: lockText });
    const manifestsBeforeRun3 = fakeA.state.assetManifests.length;

    const callsBeforeRun3 = fakeA.calls.length;
    const secretPutsBeforeRun3 = fakeA.state.secretPuts.length;
    await deploy({ rootDir: rootA, source: HELLO_SOURCE, fake: fakeA, preLock: lockText });

    // 不重复建资源（D1 create 零新增）
    expect(
      fakeA.calls
        .slice(callsBeforeRun3)
        .filter((c) => c.method === 'POST' && c.url.endsWith('/d1/database')),
    ).toHaveLength(0);
    // 不重写 secret
    expect(fakeA.state.secretPuts.length).toBe(secretPutsBeforeRun3);
    // 未变资产 hash 清单逐项相同（真机侧 CF 按 hash 判定「缺失才传」→ hash 不变即不重传）
    const run2Manifests = fakeA.state.assetManifests.slice(manifestsBeforeRun2, manifestsBeforeRun3);
    const run3Manifests = fakeA.state.assetManifests.slice(manifestsBeforeRun3);
    expect(run3Manifests.length).toBeGreaterThan(0);
    expect(run3Manifests).toEqual(run2Manifests);
  });
});

describe('#284 B5：卸载一视同仁（官方/第三方同口径，零残留）', () => {
  /** fixture 包（PR #421 契约：manifest 无 storage/tables——落点随 core 走）：建专属库 + 迁移。 */
  async function writeSharedFixture(dir: string, id: string, version = '0.1.0'): Promise<void> {
    await mkdir(join(dir, 'migrations', id), { recursive: true });
    const table = `${id.replaceAll('-', '_')}_items`;
    await writeFile(
      join(dir, 'manifest.json'),
      `${JSON.stringify(
        {
          id,
          version,
          runtimes: ['worker'],
          route: `/m/${id}`,
          permissions: ['storage'],
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(join(dir, 'worker.js'), 'export default { fetch: () => new Response("ok") };\n');
    await writeFile(join(dir, 'LICENSE'), 'AGPL-3.0-only\n');
    await writeFile(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: `@acme/${id}`, version, files: ['manifest.json', 'worker.js', 'LICENSE', 'migrations'] }, null, 2)}\n`,
    );
    await writeFile(
      join(dir, 'migrations', id, '0001_init.sql'),
      `CREATE TABLE IF NOT EXISTS ${table} (id INTEGER PRIMARY KEY);\n`,
    );
  }

  it('npm 本地命中的模块与同内容 file: 目录：卸载结果逐字相同，sqlite_master 零残留', { timeout: 180_000 }, async () => {
    const results: Array<{ rootDir: string; fake: Fake }> = [];
    for (const [tag, source] of [
      ['npm', 'npm:@acme/todo@0.1.0'],
      ['file', 'file:./fixtures/todo'],
    ] as const) {
      const rootDir = await makeRootDir(`rm-${tag}`);
      if (tag === 'npm') {
        // 发布形态落 node_modules（npm 本地命中）
        await writeSharedFixture(join(rootDir, 'node_modules', '@acme', 'todo'), 'todo');
      } else {
        // 本地目录形态（file:）
        await writeSharedFixture(join(rootDir, 'fixtures', 'todo'), 'todo');
      }
      const fake = makeCfRestFake();
      await runNineSteps({
        rootDir,
        client: new RestClient({ token: 't', fetchImpl: fake.fetchImpl }),
        workbenchDir: workbenchDirOf(rootDir),
      configOverride: {
          domain: '',
          modules: [{ id: 'todo', source }],
          storage: { provider: 'r2', bucket: 'unself-storage' },
        },
        yes: true,
        fetchJwks: async () => FIXED_JWKS,
        http: SMOKE_OK,
        reporter: { step: () => {}, log: () => {} },
      });
      // 装好了：注册表有行、专属库已建（#421：每模块无条件专属库）
      expect(fake.state.registry.get('todo')?.enabled).toBe(1);
      expect(fake.state.d1.has('unself-todo')).toBe(true);

      const removed = await removeModule({
        rootDir,
        moduleId: 'todo',
        client: new RestClient({ token: 't', fetchImpl: fake.fetchImpl }),
      configOverride: {
          domain: '',
          modules: [{ id: 'todo', source }],
          storage: { provider: 'r2', bucket: 'unself-storage' },
        },
        log: () => {},
      });
      results.push({ rootDir, fake });
      // 与来源无关的卸载结果（同口径）：按 id 删专属库，不逐表 DROP
      expect(removed.plan).toEqual({ moduleId: 'todo', resource: 'dedicated-database' });
      expect(removed.databaseDeleted).toBe(true);
      expect(removed.removedFromRegistry).toBe(true);
      expect(removed.workerDeleted).toBe(true);
      // 零残留：专属库整库消失（数据表 + 记账表随库消失）、注册表无行、Worker 不存在、
      // core/modules 共享库完好（误删防线）
      expect(fake.state.deletedD1).toEqual(['unself-todo']);
      expect(fake.state.droppedTables).toEqual([]);
      const dbNames = (await d1List(
        new RestClient({ token: 't', fetchImpl: fake.fetchImpl }),
        'f7351bdd-acc0-0000-0000-000000000001',
      )).map((d) => d.name);
      expect(dbNames.sort()).toEqual(['unself-core', 'unself-modules']);
      expect(fake.state.registry.get('todo')).toBeUndefined();
      expect(fake.state.existingWorkers.has('unself-module-todo')).toBe(false);
      // lock 台账也清了该模块
      const lock = JSON.parse(await readFile(join(rootDir, 'unself.lock'), 'utf8')) as { modules: Record<string, unknown> };
      expect(lock.modules.todo).toBeUndefined();
    }
    // 两次卸载的结果态一致（官方/第三方一视同仁）
    expect(results[1]!.fake.state.deletedD1).toEqual(results[0]!.fake.state.deletedD1);
  });
});
