// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 引擎卸载（#270；PR #421 口径）行为测试：卸载 = 平台删该模块的专属 D1 库（unself-<id>），
 * 不逐表 DROP——库内数据表与记账表 unself_migrations_<id> 随库消失。
 *
 * 断言全部落在「发了哪些请求、账户态如何变」，与九步测试同一边界（cf-rest-fake）。
 * 误删防线（硬规则，条条有测）：
 * - 只删 unself-<id> 这一个专属库（DELETE 请求命中派生 uuid）；
 * - 别人的专属库与 core / modules 共享库一律不碰（零 DELETE）；
 * - 模块自管存储（plan.selfManagedStorage）→ 平台不删库（databaseDeleted=false）；
 * - 专属库不存在（本来没装 / 老实例）→ 幂等跳过，不报错。
 * 其余卸载动作照旧断言：撤路由、删 Worker、注册表删行（token 失效）、更新 unself.lock。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { makeCfRestFake, fakeD1Uuid } from './helpers/cf-rest-fake';
import { createCoreControlPlane } from '../../src/engine/control-plane';
import { RestClient, d1List, d1Create } from '../../src/engine/rest';
import { emptyLock, serializeLock } from '../../src/engine/lock';
import { removeModule } from '../../src/engine/uninstall';

const ACCOUNT = 'f7351bdd-acc0-0000-0000-000000000001';

/** 造一个「已装模块」的账户态：registry 快照（+ 调用方预置 Worker/记账/路由）。
 * 快照 manifest 不含 storage/tables（PR #421 契约）：卸载按 id 删专属资源，不读落点声明。 */
async function seed(input: {
  id: string;
  fake: ReturnType<typeof makeCfRestFake>;
}): Promise<{ client: RestClient; coreUuid: string }> {
  const client = new RestClient({ token: 't', fetchImpl: input.fake.fetchImpl });
  const coreUuid = await dbUuid(client, 'unself-core');
  const manifest = {
    id: input.id,
    version: '1.0.0',
    runtimes: ['worker'],
    route: `/m/${input.id}`,
    entry: `https://team.example.com/m/${input.id}/`,
  };
  await createCoreControlPlane(client, ACCOUNT, coreUuid).upsertModule({ id: input.id, enabled: true, manifest });
  return { client, coreUuid };
}

/** fake 里某个库的 uuid（按库名确定性派生）。 */
async function dbUuid(client: RestClient, name: string): Promise<string> {
  const dbs = await d1List(client, ACCOUNT);
  const found = dbs.find((d) => d.name === name);
  if (!found) throw new Error(`fake 无 D1 ${name}`);
  return found.uuid;
}

/** fake 收到的全部 D1 DELETE 请求（删库调用）。 */
function d1Deletes(fake: ReturnType<typeof makeCfRestFake>): Array<{ method: string; url: string }> {
  return fake.calls.filter((c) => c.method === 'DELETE' && /\/d1\/database\//.test(c.url));
}

async function makeInstance(tag: string, lockText?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `unself-270-${tag}-`));
  await writeFile(
    join(dir, 'unself.config.jsonc'),
    '{"domain":"team.example.com","modules":[],"storage":{"provider":"r2","bucket":"unself-storage"}}\n',
  );
  if (lockText !== undefined) await writeFile(join(dir, 'unself.lock'), lockText);
  return dir;
}

describe('#270 引擎卸载：删专属库（PR #421 口径），不逐表 DROP', () => {
  it('专属库被整库删除：DELETE 命中 unself-<id> 的派生 uuid；别的库与任何 DROP 都不出现', async () => {
    const fake = makeCfRestFake({
      existingD1: ['unself-core', 'unself-modules', 'unself-todo', 'unself-notes'],
      existingWorkers: ['unself-module-todo'],
      existingLedger: {
        unself_migrations_todo: ['0001_init.sql'],
        unself_migrations_notes: ['0001_init.sql'],
      },
      zones: { 'team.example.com': 'zone-1' },
      routes: [['team.example.com/m/todo/*', 'unself-module-todo']],
    });
    const { client, coreUuid } = await seed({ id: 'todo', fake });
    const todoUuid = await dbUuid(client, 'unself-todo');
    const notesUuid = await dbUuid(client, 'unself-notes');
    const modulesUuid = await dbUuid(client, 'unself-modules');
    const rootDir = await makeInstance('dedicated');

    const result = await removeModule({ rootDir, moduleId: 'todo', client });

    // 结果形状：plan 按 id 推出；专属库已删；其余动作照常
    expect(result.moduleId).toBe('todo');
    expect(result.plan).toEqual({ moduleId: 'todo', resource: 'dedicated-database' });
    expect(result.databaseDeleted).toBe(true);
    expect(result.routeRemoved).toBe(true);
    expect(result.workerDeleted).toBe(true);
    expect(result.removedFromRegistry).toBe(true);
    expect(result.lockUpdated).toBe(false); // 此实例无 unself.lock → 无台账可更新（lock 行为另有专测）

    // 误删防线①：唯一一次 D1 删库调用，命中 todo 专属库的派生 uuid
    expect(d1Deletes(fake)).toEqual([
      { method: 'DELETE', url: `/accounts/${ACCOUNT}/d1/database/${todoUuid}` },
    ]);
    // 误删防线②：别人的专属库（notes）与 core / modules 共享库完好；库列表只剩它们
    const left = (await d1List(client, ACCOUNT)).map((d) => d.name);
    expect(left.sort()).toEqual(['unself-core', 'unself-modules', 'unself-notes']);
    expect(left).not.toContain('unself-todo');
    expect(coreUuid).toBe(fakeD1Uuid('unself-core'));
    expect(notesUuid).toBe(fakeD1Uuid('unself-notes'));
    expect(modulesUuid).toBe(fakeD1Uuid('unself-modules'));
    // 整库删口径：无任何 DROP TABLE 请求（记账表随库消失，不单独清）
    expect(fake.state.droppedTables).toEqual([]);

    // 路由与 Worker 消失、注册表无该模块
    expect(fake.state.routes.has('team.example.com/m/todo/*')).toBe(false);
    expect(fake.state.deletedWorkers.has('unself-module-todo')).toBe(true);
    expect(fake.state.existingWorkers.has('unself-module-todo')).toBe(false);
    const registry = await createCoreControlPlane(client, ACCOUNT, coreUuid).readRegistry();
    expect(registry.find((m) => m.id === 'todo')).toBeUndefined();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('注册表快照在案也按 id 删库（manifest 无落点字段，快照内容不改变删除对象）', async () => {
    const fake = makeCfRestFake({
      existingD1: ['unself-core', 'unself-modules', 'unself-notes'],
      existingWorkers: ['unself-module-notes'],
      existingLedger: { unself_migrations_notes: ['0001_init.sql'] },
    });
    const { client } = await seed({ id: 'notes', fake });
    const notesUuid = await dbUuid(client, 'unself-notes');
    const rootDir = await makeInstance('snapshot');
    const result = await removeModule({ rootDir, moduleId: 'notes', client });

    expect(result.plan).toEqual({ moduleId: 'notes', resource: 'dedicated-database' });
    expect(result.databaseDeleted).toBe(true);
    expect(d1Deletes(fake)).toEqual([{ method: 'DELETE', url: `/accounts/${ACCOUNT}/d1/database/${notesUuid}` }]);
    expect((await d1List(client, ACCOUNT)).map((d) => d.name)).toEqual(['unself-core', 'unself-modules']);
    // 无 domain → 无 zone 路由动作
    expect(fake.find('/workers/routes')).toBeUndefined();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('平台不碰数据（自管存储/老实例形态：账户里无该模块专属库）→ databaseDeleted=false，零删库调用；其余动作照常', async () => {
    // 自管模块（或 PR #421 前的老实例）的账户特征：专属库 unself-<id> 从未建/已不在——
    // 平台手上没有可删的资源，只能不碰数据；Worker/路由/注册表照常清。
    const fake = makeCfRestFake({
      existingD1: ['unself-core', 'unself-modules'],
      existingWorkers: ['unself-module-hello'],
      existingLedger: { unself_migrations_core: ['0001_init.sql'] },
    });
    const { client, coreUuid } = await seed({ id: 'hello', fake });
    const rootDir = await makeInstance('nodata');
    const result = await removeModule({ rootDir, moduleId: 'hello', client });

    expect(result.databaseDeleted).toBe(false);
    expect(d1Deletes(fake)).toEqual([]);
    expect(fake.state.deletedD1).toEqual([]);
    // core / modules 库完好（误删防线）
    expect((await d1List(client, ACCOUNT)).map((d) => d.name).sort()).toEqual(['unself-core', 'unself-modules']);
    // 其余卸载动作照常完成
    expect(result.workerDeleted).toBe(true);
    expect(result.removedFromRegistry).toBe(true);
    expect((await createCoreControlPlane(client, ACCOUNT, coreUuid).readRegistry()).find((m) => m.id === 'hello')).toBeUndefined();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('幂等：库/Worker/注册表行都不存在 → 不报错、databaseDeleted=false、零删库调用', async () => {
    const fake = makeCfRestFake({
      existingD1: ['unself-core', 'unself-modules'],
      existingWorkers: ['unself-module-todo'],
      zones: { 'team.example.com': 'zone-1' },
      routes: [['team.example.com/m/todo/*', 'unself-module-todo']],
    });
    const { client } = await seed({ id: 'todo', fake });
    const rootDir = await makeInstance('idem');
    const first = await removeModule({ rootDir, moduleId: 'todo', client });

    expect(first.databaseDeleted).toBe(false); // 本来就没装（无专属库）→ 幂等跳过
    expect(first.workerDeleted).toBe(true);
    expect(first.removedFromRegistry).toBe(true);

    // 第二次：专属库已被第一趟删掉，Worker/注册表行也没了
    const second = await removeModule({ rootDir, moduleId: 'todo', client });

    expect(second.databaseDeleted).toBe(false);
    expect(second.workerDeleted).toBe(false);
    expect(second.removedFromRegistry).toBe(false);
    // 全程只有「别人专属库都不在」的账户态：无任何 D1 删库调用、无任何 DROP
    expect(d1Deletes(fake)).toEqual([]);
    expect(fake.state.droppedTables).toEqual([]);
    expect((await d1List(client, ACCOUNT)).map((d) => d.name)).toEqual(['unself-core', 'unself-modules']);
    await rm(rootDir, { recursive: true, force: true });
  });

  it('卸完重装（applyMigrations）：库已删 → 专属库重建、记账从零重放，而不是被记账跳过', async () => {
    const fake = makeCfRestFake({
      existingD1: ['unself-core', 'unself-modules', 'unself-todo'],
      existingWorkers: ['unself-module-todo'],
      existingLedger: { unself_migrations_todo: ['0001_init.sql'] },
    });
    const { client } = await seed({ id: 'todo', fake });
    const rootDir = await makeInstance('reinstall');
    await removeModule({ rootDir, moduleId: 'todo', client });

    // 重装：同一份迁移再应用（整库删后库/记账都消失 → 重建专属库 + 记账从零重放）
    expect(fake.state.deletedD1).toEqual(['unself-todo']);
    await d1Create(client, ACCOUNT, 'unself-todo'); // 重装的 ensureD1 重建同名专属库（uuid 按名派生，与删前一致）
    const todoUuid = await dbUuid(client, 'unself-todo');
    expect(todoUuid).toBe(fakeD1Uuid('unself-todo'));
    const cp = createCoreControlPlane(client, ACCOUNT, todoUuid);
    expect(await cp.appliedMigrations('todo')).toEqual([]);
    const report = await cp.applyMigrations('todo', [
      { name: '0001_init.sql', sql: 'CREATE TABLE IF NOT EXISTS todo_items (id TEXT);' },
    ]);
    expect(report.applied).toEqual(['0001_init.sql']);
    expect(report.skipped).toEqual([]);
    await rm(rootDir, { recursive: true, force: true });
  });

  it('更新 unself.lock：去模块条目与专属库/worker 台账，保留其它资源', async () => {
    const fake = makeCfRestFake({
      existingD1: ['unself-core', 'unself-modules'],
      existingWorkers: ['unself-module-todo', 'unself-workbench'],
    });
    const { client, coreUuid } = await seed({ id: 'todo', fake });
    const lock = emptyLock();
    lock.modules.todo = {
      source: 'builtin:todo',
      version: '1.0.0',
      manifestHash: 'a'.repeat(64),
      contractVersion: '1.0',
    };
    lock.modules.other = {
      source: 'builtin:other',
      version: '1.0.0',
      manifestHash: 'b'.repeat(64),
      contractVersion: '1.0',
    };
    lock.resources = {
      d1: [
        { name: 'unself-core', id: coreUuid },
        { name: 'unself-todo', id: fakeD1Uuid('unself-todo') },
      ],
      kv: [],
      r2: [],
      workers: [{ name: 'unself-module-todo' }, { name: 'unself-workbench' }],
    };
    const rootDir = await makeInstance('lock', serializeLock(lock));

    const result = await removeModule({ rootDir, moduleId: 'todo', client });
    expect(result.lockUpdated).toBe(true);

    const next = JSON.parse(await readFile(join(rootDir, 'unself.lock'), 'utf8')) as {
      modules: Record<string, unknown>;
      resources: { workers: Array<{ name: string }>; d1: Array<{ name: string }> };
    };
    expect(next.modules.todo).toBeUndefined();
    expect(next.modules.other).toBeDefined();
    expect(next.resources.workers.map((w) => w.name)).toEqual(['unself-workbench']);
    expect(next.resources.d1.map((d) => d.name)).toEqual(['unself-core']);
    await rm(rootDir, { recursive: true, force: true });
  });

  it('资源命名空间：注册表落 <ns>-core，删库也只删 <ns>-todo（前缀派生一致；core/modules 不碰）', async () => {
    const fake = makeCfRestFake({
      existingD1: ['probe270-core', 'probe270-modules', 'probe270-todo', 'probe270-notes'],
      existingWorkers: ['probe270-module-todo'],
      existingLedger: { unself_migrations_todo: ['0001_init.sql'] },
    });
    const client = new RestClient({ token: 't', fetchImpl: fake.fetchImpl });
    // 命名空间实例的注册表：core uuid 按 probe270-core 派生
    const nsCoreUuid = (await d1List(client, ACCOUNT)).find((d) => d.name === 'probe270-core')!.uuid;
    const nsTodoUuid = (await d1List(client, ACCOUNT)).find((d) => d.name === 'probe270-todo')!.uuid;
    const nsNotesUuid = (await d1List(client, ACCOUNT)).find((d) => d.name === 'probe270-notes')!.uuid;
    await createCoreControlPlane(client, ACCOUNT, nsCoreUuid).upsertModule({
      id: 'todo',
      enabled: true,
      manifest: {
        id: 'todo',
        version: '1.0.0',
        runtimes: ['worker'],
        route: '/m/todo',
        entry: 'https://team.example.com/m/todo/',
      },
    });
    const rootDir = await makeInstance('ns');
    const result = await removeModule({
      rootDir,
      moduleId: 'todo',
      client,
      configOverride: {
        domain: '',
        namespace: 'probe270',
        modules: [],
        storage: { provider: 'r2', bucket: 'probe270-storage' },
      },
    });
    expect(result.databaseDeleted).toBe(true);
    expect(d1Deletes(fake)).toEqual([{ method: 'DELETE', url: `/accounts/${ACCOUNT}/d1/database/${nsTodoUuid}` }]);
    const left = (await d1List(client, ACCOUNT)).map((d) => d.name);
    expect(left.sort()).toEqual(['probe270-core', 'probe270-modules', 'probe270-notes']);
    expect(nsCoreUuid).toBe(fakeD1Uuid('probe270-core'));
    expect(nsNotesUuid).toBe(fakeD1Uuid('probe270-notes'));
    await rm(rootDir, { recursive: true, force: true });
  });
});
