// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/index';

const app = createApp();
import { generateInstanceKeyPair } from '../src/keys';
import { createCoreDb, type CoreTestDb } from './test-factory';
import { lookupConnectModule, verifyConnectCredential } from '../src/services/connect-registry';

const helloManifest = {
  id: 'hello',
  route: '/m/hello',
  runtimes: ['worker'],
  version: '1.0.0',
  icon: 'inbox',
};

/** 造一个带 admin/user 会话 Cookie 的环境；用户行落真 users 表（迁移 0001）。 */
async function envFor(role: 'admin' | 'user'): Promise<{
  env: { JWT_PRIVATE_KEY: string; CORE_DB: D1Database };
  db: CoreTestDb;
  cookie: string;
}> {
  const pair = await generateInstanceKeyPair();
  const { createSessionToken } = await import('../src/session');
  const token = await createSessionToken(
    { uid: `u_${role}`, iss: 'https://idp', sub: `sub-${role}`, name: role },
    pair.privateKeyPem,
  );
  const db = createCoreDb();
  db.run(
    'INSERT INTO users (id, issuer, sub, display_name, role) VALUES (?, ?, ?, ?, ?)',
    'u_admin',
    'https://idp',
    'sub-admin',
    '管理',
    'admin',
  );
  db.run(
    'INSERT INTO users (id, issuer, sub, display_name, role) VALUES (?, ?, ?, ?, ?)',
    'u_user',
    'https://idp',
    'sub-user',
    '成员',
    'user',
  );
  return {
    env: { JWT_PRIVATE_KEY: pair.privateKeyPem, CORE_DB: db.d1 },
    db,
    cookie: `unself_session=${token}`,
  };
}

const REG_URL = 'https://t.example/api/admin/modules';

function register(
  env: { JWT_PRIVATE_KEY: string; CORE_DB: D1Database },
  cookie: string,
  body: unknown,
) {
  return app.request(
    REG_URL,
    {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    env,
  );
}

describe('registry CRUD 与启停语义（#7）', () => {
  it('接入两列合并语义（#348 review 定案）：未写保留旧值，201 回合并后真行；mode 显式给出才核对 connect/entry', async () => {
    const { env, cookie } = await envFor('admin');
    // 首次注册：显式写两列（管理接口路径的用户选择）
    const first = await register(env, cookie, {
      id: 'hello',
      enabled: true,
      manifest: helloManifest,
      mode: 'connect',
      entry: 'https://bridge.example.com/m/bridge/',
      credential_hash: 'a'.repeat(64),
    });
    expect(first.status).toBe(201);
    const created = (await first.json()) as Record<string, unknown>;
    expect(created).toMatchObject({
      mode: 'connect',
      entry: 'https://bridge.example.com/m/bridge/',
    });
    expect(created).not.toHaveProperty('credential_hash');
    expect(JSON.stringify(created)).not.toContain('a'.repeat(64));
    // 重新注册（装配路径：只刷新快照，接入/凭证三列全未写）→ 旧值保留；响应是 RETURNING 真行，不回显请求值
    const second = await register(env, cookie, { id: 'hello', enabled: true, manifest: helloManifest });
    expect(second.status).toBe(201);
    const kept = (await second.json()) as Record<string, unknown>;
    expect(kept).toMatchObject({
      mode: 'connect',
      entry: 'https://bridge.example.com/m/bridge/',
    });
    expect(kept).not.toHaveProperty('credential_hash');
    // mode 显式给出而 entry 缺失 → 400（不变式照旧）；mode 未写则不参与核对（列中旧值入库时已过 CHECK）
    const bad = await register(env, cookie, { id: 'other', enabled: true, manifest: helloManifest, mode: 'connect' });
    expect(bad.status).toBe(400);
  });

  it('注册模块：写入 manifest 快照，201 返回条目', async () => {
    const { env, db, cookie } = await envFor('admin');
    const res = await register(env, cookie, { id: 'hello', enabled: true, manifest: helloManifest });
    expect(res.status).toBe(201);
    const entry = (await res.json()) as { id: string; enabled: boolean; version: string };
    expect(entry.id).toBe('hello');
    expect(entry.enabled).toBe(true);
    expect(entry.version).toBe('1.0.0');

    // 断言真库行（不是替身内部 Map）
    const row = db.first<{ id: string; enabled: number; version: string; manifest_json: string }>(
      'SELECT id, enabled, version, manifest_json FROM module_registry WHERE id = ?',
      'hello',
    );
    expect(row).toEqual({
      id: 'hello',
      enabled: 1,
      version: '1.0.0',
      manifest_json: expect.any(String),
    });
    expect(JSON.parse(row!.manifest_json)).toMatchObject({ id: 'hello', version: '1.0.0' });
  });

  it('重复注册 upsert：刷新快照不炸（deploy 脚本幂等重跑）', async () => {
    const { env, cookie } = await envFor('admin');
    expect((await register(env, cookie, { id: 'hello', enabled: true, manifest: helloManifest })).status).toBe(201);
    const v2 = { ...helloManifest, version: '1.0.1' };
    const again = await register(env, cookie, { id: 'hello', enabled: true, manifest: v2 });
    expect(again.status).toBe(201);
    const list = (await (await app.request(REG_URL, { headers: { cookie } }, env)).json()) as Array<{
      version: string;
    }>;
    expect(list).toHaveLength(1);
    expect(list[0]?.version).toBe('1.0.1');
  });

  it('enabled 翻转生效；不存在的模块 404', async () => {
    const { env, db, cookie } = await envFor('admin');
    await register(env, cookie, { id: 'hello', manifest: helloManifest });
    const off = await app.request(
      `${REG_URL}/hello/enabled`,
      { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: '{"enabled":false}' },
      env,
    );
    expect(off.status).toBe(200);
    expect(db.first<{ enabled: number }>('SELECT enabled FROM module_registry WHERE id = ?', 'hello')).toEqual({
      enabled: 0,
    });
    const on = await app.request(
      `${REG_URL}/hello/enabled`,
      { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: '{"enabled":true}' },
      env,
    );
    expect(await on.json()).toEqual({ id: 'hello', enabled: true, lifecycle: 'active' });
    const ghost = await app.request(
      `${REG_URL}/ghost/enabled`,
      { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: '{"enabled":true}' },
      env,
    );
    expect(ghost.status).toBe(404);
  });

  it('成员视角 GET /api/modules 只回 enabled，且不回落点/凭证（#348 遗留收窄，#349）', async () => {
    const { env, cookie } = await envFor('admin');
    await register(env, cookie, {
      id: 'hello',
      enabled: true,
      manifest: { ...helloManifest, description: '信箱' },
      mode: 'connect',
      entry: 'https://bridge.example.com/m/bridge/',
      credential_hash: 'a'.repeat(64),
    });
    await register(env, cookie, { id: 'chat', enabled: false, manifest: { ...helloManifest, id: 'chat' } });
    const adminList = (await (await app.request(REG_URL, { headers: { cookie } }, env)).json()) as Array<{
      id: string;
    }>;
    expect(adminList.map((m) => m.id).sort()).toEqual(['chat', 'hello']);
    const memberList = (await (await app.request('https://t.example/api/modules', {}, env)).json()) as Array<
      Record<string, unknown>
    >;
    // 只回 enabled 行
    expect(memberList.map((m) => m.id)).toEqual(['hello']);
    // 收窄面（#349 U9）：id/enabled/name/manifest + entry（壳 iframe 装载的唯一地址源，
    // 值 = 注册表 entry 列）；mode/storage_level/credential_hash 继续不外泄
    expect(Object.keys(memberList[0]!).sort()).toEqual(['enabled', 'entry', 'id', 'manifest', 'name']);
    expect(memberList[0]).toMatchObject({ enabled: true, name: '信箱', entry: 'https://bridge.example.com/m/bridge/' });
    expect(memberList[0]!.manifest).toMatchObject({ id: 'hello', icon: 'inbox' });
    expect((memberList[0]!.manifest as Record<string, unknown>).entry).toBeUndefined();
    const serialized = JSON.stringify(memberList);
    // 64 位哈希与落点两列不出现在成员面；entry 是刻意的例外面（地址不是凭证）
    expect(serialized).not.toContain('a'.repeat(64));
    expect(serialized).not.toContain('"mode"');
    expect(serialized).not.toContain('"storage_level"');
    expect(serialized).not.toContain('"credential_hash"');
  });

  it('非管理员被拒：无会话 401、普通成员 403、坏 body 400', async () => {
    const { env, cookie } = await envFor('user');
    const anon = await app.request(REG_URL, { method: 'POST' }, env);
    expect(anon.status).toBe(401);
    const member = await register(env, cookie, { id: 'hello', manifest: helloManifest });
    expect(member.status).toBe(403);
    const adminEnv = await envFor('admin');
    const badBody = await register(adminEnv.env, adminEnv.cookie, { id: 'HELLO', manifest: {} });
    expect(badBody.status).toBe(400);
    const badToggle = await app.request(
      `${REG_URL}/hello/enabled`,
      { method: 'PATCH', headers: { cookie: adminEnv.cookie, 'content-type': 'application/json' }, body: '{"enabled":"yes"}' },
      adminEnv.env,
    );
    expect(badToggle.status).toBe(400);
  });

  it('启停动作写入审计（真 audit_log 表）', async () => {
    const { env, db, cookie } = await envFor('admin');
    await register(env, cookie, { id: 'hello', manifest: helloManifest });
    await app.request(
      `${REG_URL}/hello/enabled`,
      { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: '{"enabled":false}' },
      env,
    );
    const actions = db.query<{ action: string; target: string | null }>(
      'SELECT action, target FROM audit_log ORDER BY id',
    );
    expect(actions).toContainEqual({ action: 'module_upserted', target: 'hello' });
    expect(actions).toContainEqual({ action: 'module_disabled', target: 'hello' });
  });

  // --- 守护用例（审核 T1：查询列 ↔ 建表列错位即红） ------------------------

  it('接入两列（#348）：透传 + 缺省 + CHECK 不变式人话 400', async () => {
    const { env, db, cookie } = await envFor('admin');

    // 透传：mode/entry 原样落库并回显
    const created = await register(env, cookie, {
      id: 'hello',
      manifest: helloManifest,
      mode: 'connect',
      entry: 'https://self.example.com/hello/',
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      mode: 'connect',
      entry: 'https://self.example.com/hello/',
    });

    // 缺省：不带接入字段 → mode=direct，entry 空
    await register(env, cookie, { id: 'plain', manifest: helloManifest });
    const plain = db.first<Record<string, unknown>>("SELECT mode, entry FROM module_registry WHERE id = 'plain'");
    expect(plain).toEqual({ mode: 'direct', entry: null });

    // 反面：connect 而 entry 为空 → 400 人话（与 0012 CHECK 同一规则）
    const bad = await register(env, cookie, { id: 'bad', manifest: helloManifest, mode: 'connect' });
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { error: string; detail?: string };
    expect(badBody.detail ?? badBody.error).toContain('entry');

    // 反面：非法 mode → 400
    expect((await register(env, cookie, { id: 'x1', manifest: helloManifest, mode: 'quantum' })).status).toBe(400);

    // storage_level 已删（PR #421）：请求带了也被忽略（zod 对象层剪掉未知键，不 400）；
    // 响应与真库行都不含 storage_level
    const withLevel = await register(env, cookie, { id: 'x2', manifest: helloManifest, storage_level: 'core' });
    expect(withLevel.status).toBe(201);
    const levelEntry = (await withLevel.json()) as Record<string, unknown>;
    expect(levelEntry).not.toHaveProperty('storage_level');
    expect(db.first<Record<string, unknown>>("SELECT id FROM module_registry WHERE id = 'x2'")).toMatchObject({ id: 'x2' });

    // 空串归一为 null（不用空串占位）
    await register(env, cookie, { id: 'blank', manifest: helloManifest, mode: 'direct', entry: '' });
    const blank = db.first<Record<string, unknown>>("SELECT entry FROM module_registry WHERE id = 'blank'");
    expect(blank).toEqual({ entry: null });
  });

  it('守护：module_registry 行结构 == 迁移建表列（幻影列/漏列即红）', async () => {
    const { env, db, cookie } = await envFor('admin');
    expect(db.columns('module_registry')).toEqual([
      'id',
      'enabled',
      'version',
      'manifest_json',
      'entry',
      'mode',
      'credential_hash',
      'config_values',
      'lifecycle',
      'db_dsn',
    ]);
    await register(env, cookie, { id: 'hello', manifest: helloManifest });

    // 真库全字段行：列集合必须与建表一致（历史幻影列会在此暴露）
    const row = db.first<Record<string, unknown>>('SELECT * FROM module_registry WHERE id = ?', 'hello');
    expect(Object.keys(row ?? {}).sort()).toEqual([...db.columns('module_registry')].sort());

    // 路由级：源码 SELECT 一旦引用不存在的列，这里就是 500（而非假 D1 的静默绿）
    const list = await app.request(REG_URL, { headers: { cookie } }, env);
    expect(list.status).toBe(200);
    const entries = (await list.json()) as Array<Record<string, unknown>>;
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual([
      'enabled',
      'entry',
      'id',
      'lifecycle',
      'manifest',
      'mode',
      'version',
    ]);
  });

  it('守护：真 schema 约束生效（users UNIQUE(issuer,sub)、module_registry NOT NULL）', async () => {
    const { db } = await envFor('admin');
    expect(() =>
      db.run(
        'INSERT INTO users (id, issuer, sub, role) VALUES (?, ?, ?, ?)',
        'u_dup',
        'https://idp',
        'sub-admin',
        'user',
      ),
    ).toThrow(); // 同一 issuer+sub 二次建档必须违反 UNIQUE
    expect(() => db.run('INSERT INTO module_registry (id, enabled) VALUES (?, ?)', 'bad', 1)).toThrow(); // manifest_json NOT NULL
  });

  it('守护：真 schema 约束生效（credential_hash 可空、无伪约束）', async () => {
    const { db } = await envFor('admin');
    db.run(
      "INSERT INTO module_registry (id, enabled, manifest_json, credential_hash) VALUES ('with', 1, '{}', ?)",
      'b'.repeat(64),
    );
    expect(db.first<{ credential_hash: string }>("SELECT credential_hash FROM module_registry WHERE id = 'with'")).toEqual({
      credential_hash: 'b'.repeat(64),
    });
    // 可空：不写即 NULL（0013 无 NOT NULL/CHECK——「保存后才必有值」是流程事实，非列约束）
    db.run("INSERT INTO module_registry (id, enabled, manifest_json) VALUES ('bare', 1, '{}')");
    expect(db.first<{ credential_hash: string | null }>("SELECT credential_hash FROM module_registry WHERE id = 'bare'")).toEqual({
      credential_hash: null,
    });
  });
});

describe('反连接入：POST /api/admin/modules/connect-register（#349，决策 #109 两段式）', () => {
  const KEY_HASH = 'c'.repeat(64);
  const CONNECT_URL = 'https://t.example/api/admin/modules/connect-register';

  function connectRegister(
    env: { JWT_PRIVATE_KEY: string; CORE_DB: D1Database },
    cookie: string,
    body: unknown,
  ) {
    return app.request(
      CONNECT_URL,
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      },
      env,
    );
  }

  it('注册成功：记账一行 pending 态（mode=connect + credential_hash + enabled=false），哈希只落哈希不入 manifest', async () => {
    const { env, db, cookie } = await envFor('admin');
    const res = await connectRegister(env, cookie, { moduleId: 'hello', keyHash: KEY_HASH });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: 'hello', mode: 'connect', enabled: false, lifecycle: 'pending' });

    // 真库行：pending 态语义（保存前的记账态）；entry = core 隧道路由（请求 origin 推导）
    const row = db.first<Record<string, unknown>>(
      'SELECT enabled, lifecycle, mode, credential_hash, entry, manifest_json FROM module_registry WHERE id = ?',
      'hello',
    );
    expect(row).toMatchObject({
      enabled: 0,
      lifecycle: 'pending',
      mode: 'connect',
      credential_hash: KEY_HASH,
      entry: 'https://t.example/m/hello/',
    });
    // 占位 manifest 不含哈希/明文（凭证只走 credential_hash 列）；地址只在 entry 列（U9：快照不承载地址）
    expect(row!.manifest_json).not.toContain(KEY_HASH);
    const pendingManifest = JSON.parse(row!.manifest_json as string) as Record<string, unknown>;
    expect(pendingManifest).toMatchObject({ id: 'hello', route: '/m/hello' });
    expect(pendingManifest.entry).toBeUndefined();
    // 记账动作留审计
    expect(db.query('SELECT action, target FROM audit_log')).toContainEqual({
      action: 'module_connect_registered',
      target: 'hello',
    });
  });

  it('keyHash 形状错拒：非 64 位小写 hex（大写/短哈希/非 hex/非串）都 400 人话且不落库', async () => {
    const { env, db, cookie } = await envFor('admin');
    const bads = [
      'C'.repeat(64), // 大写
      'c'.repeat(63), // 短一位
      'c'.repeat(65), // 长一位
      `x${'c'.repeat(63)}`, // 非 hex
      123, // 非串
    ];
    for (const keyHash of bads) {
      const res = await connectRegister(env, cookie, { moduleId: 'hello', keyHash });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; detail?: string };
      expect(body.detail ?? body.error).toContain('keyHash');
    }
    // 同理 moduleId 形状错拒
    expect((await connectRegister(env, cookie, { moduleId: 'Hello', keyHash: KEY_HASH })).status).toBe(400);
    expect(db.query('SELECT id FROM module_registry')).toEqual([]);
    expect(db.query('SELECT id FROM audit_log')).toEqual([]);
  });

  it('请求带 storageLevel 被忽略：200/201 但不落库不回显（PR #421 落点由部署环境提供，不再是选项）', async () => {
    const { env, cookie } = await envFor('admin');
    const res = await connectRegister(env, cookie, { moduleId: 'hello', keyHash: KEY_HASH, storageLevel: 'mega' });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ id: 'hello', mode: 'connect', lifecycle: 'pending' });
    expect(body).not.toHaveProperty('storageLevel');
    expect(body).not.toHaveProperty('storage_level');
  });

  it('重放幂等（双击/重试）：同一 moduleId 覆盖哈希，不建第二行', async () => {
    const { env, db, cookie } = await envFor('admin');
    // 第一次记账
    expect((await connectRegister(env, cookie, { moduleId: 'hello', keyHash: 'a'.repeat(64) })).status).toBe(201);
    // 重放：换哈希 → 覆盖哈希，仍只一行
    const again = await connectRegister(env, cookie, { moduleId: 'hello', keyHash: 'b'.repeat(64), storageLevel: 'core' });
    expect(again.status).toBe(201);
    const rows = db.query<Record<string, unknown>>(
      'SELECT credential_hash, enabled FROM module_registry WHERE id = ?',
      'hello',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ credential_hash: 'b'.repeat(64), enabled: 0 });
  });

  it('两段式：保存（既有 POST /api/admin/modules upsert，未写 credential_hash）激活且哈希保留', async () => {
    const { env, db, cookie } = await envFor('admin');
    await connectRegister(env, cookie, { moduleId: 'hello', keyHash: KEY_HASH });
    // 第②段：测试连接绿 → 保存。manifest 快照入库、enabled=true；哈希未写保留（凭证不因保存被冲掉）
    const saved = await register(env, cookie, {
      id: 'hello',
      enabled: true,
      manifest: { ...helloManifest, description: '信箱' },
      mode: 'connect',
      entry: 'https://bridge.example.com/m/bridge/',
    });
    expect(saved.status).toBe(201);
    const row = db.first<Record<string, unknown>>(
      'SELECT enabled, lifecycle, credential_hash, mode, entry FROM module_registry WHERE id = ?',
      'hello',
    );
    expect(row).toEqual({
      enabled: 1,
      lifecycle: 'active',
      credential_hash: KEY_HASH,
      mode: 'connect',
      entry: 'https://bridge.example.com/m/bridge/',
    });
    // 真快照覆盖占位
    expect(JSON.parse(db.first<{ manifest_json: string }>("SELECT manifest_json FROM module_registry WHERE id = 'hello'")!.manifest_json)).toMatchObject({
      version: '1.0.0',
      description: '信箱',
    });
  });

  it('授权沿用管理守卫：无会话 401、普通成员 403（不落库不审计）', async () => {
    const { env, db, cookie } = await envFor('user');
    const anon = await app.request(CONNECT_URL, { method: 'POST', body: JSON.stringify({ moduleId: 'hello', keyHash: KEY_HASH }) }, env);
    expect(anon.status).toBe(401);
    const member = await connectRegister(env, cookie, { moduleId: 'hello', keyHash: KEY_HASH });
    expect(member.status).toBe(403);
    expect(db.query('SELECT id FROM module_registry')).toEqual([]);
    expect(db.query('SELECT id FROM audit_log')).toEqual([]);
  });

  it('pending 态不出现在成员侧清单（enabled=false 被过滤）；激活后以最小可见面出现', async () => {
    const { env, cookie } = await envFor('admin');
    await connectRegister(env, cookie, { moduleId: 'hello', keyHash: KEY_HASH });
    let memberList = (await (await app.request('https://t.example/api/modules', {}, env)).json()) as unknown[];
    expect(memberList).toEqual([]);
    await register(env, cookie, { id: 'hello', enabled: true, manifest: helloManifest, mode: 'connect', entry: 'https://bridge.example.com/m/bridge/' });
    memberList = (await (await app.request('https://t.example/api/modules', {}, env)).json()) as Array<Record<string, unknown>>;
    expect(memberList).toHaveLength(1);
    expect(Object.keys(memberList[0]!).sort()).toEqual(['enabled', 'entry', 'id', 'manifest', 'name']);
  });
});

describe('模块 lifecycle（#349：pending/active/disabled）', () => {
  const CONNECT_URL = 'https://t.example/api/admin/modules/connect-register';

  function connectRegister(
    env: { JWT_PRIVATE_KEY: string; CORE_DB: D1Database },
    cookie: string,
    body: unknown,
  ) {
    return app.request(
      CONNECT_URL,
      { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
  }

  it('管理员 upsert/toggle 写 active/disabled：enabled 是 lifecycle 的正门', async () => {
    const { env, db, cookie } = await envFor('admin');
    const on = await register(env, cookie, { id: 'hello', enabled: true, manifest: helloManifest });
    expect(await on.json()).toMatchObject({ enabled: true, lifecycle: 'active' });
    expect(db.first<{ lifecycle: string }>("SELECT lifecycle FROM module_registry WHERE id = 'hello'")).toEqual({
      lifecycle: 'active',
    });

    const off = await register(env, cookie, { id: 'hello', enabled: false, manifest: helloManifest });
    expect(await off.json()).toMatchObject({ enabled: false, lifecycle: 'disabled' });
    expect(db.first<{ lifecycle: string }>("SELECT lifecycle FROM module_registry WHERE id = 'hello'")).toEqual({
      lifecycle: 'disabled',
    });

    const toggled = await app.request(
      `${REG_URL}/hello/toggle`,
      { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"enabled":true}' },
      env,
    );
    expect(await toggled.json()).toEqual({ id: 'hello', enabled: true, lifecycle: 'active' });
  });

  it('已 pending 重记账：只覆盖哈希（保留 manifest/version/enabled），真清单不被清回占位', async () => {
    const { env, db, cookie } = await envFor('admin');
    expect((await connectRegister(env, cookie, { moduleId: 'hello', keyHash: 'a'.repeat(64) })).status).toBe(201);
    // 模块已自报真清单（模拟「测试连接」后 connect-manifest 已覆盖占位）
    db.run(
      'UPDATE module_registry SET manifest_json = ?, version = ? WHERE id = ?',
      JSON.stringify({ ...helloManifest, version: '1.4.2', description: '真清单' }),
      '1.4.2',
      'hello',
    );

    const again = await connectRegister(env, cookie, { moduleId: 'hello', keyHash: 'b'.repeat(64) });
    expect(again.status).toBe(201);
    expect(await again.json()).toMatchObject({ enabled: false, lifecycle: 'pending' });

    const row = db.first<Record<string, unknown>>(
      'SELECT enabled, lifecycle, credential_hash, version, manifest_json FROM module_registry WHERE id = ?',
      'hello',
    );
    expect(row).toMatchObject({
      enabled: 0,
      lifecycle: 'pending',
      credential_hash: 'b'.repeat(64),
      version: '1.4.2',
    });
    expect(row).not.toHaveProperty('storage_level');
    const manifest = JSON.parse(row!.manifest_json as string) as Record<string, unknown>;
    expect(manifest).toMatchObject({ version: '1.4.2', description: '真清单' });
  });

  it('已 active / disabled 重记账 → 409，整行不动（哈希/manifest/enabled/lifecycle 全保留）', async () => {
    const { env, db, cookie } = await envFor('admin');
    const hash = 'a'.repeat(64);
    await register(env, cookie, {
      id: 'hello',
      enabled: true,
      manifest: helloManifest,
      mode: 'connect',
      entry: 'https://bridge.example.com/m/hello/',
      credential_hash: hash,
    });

    const active = await connectRegister(env, cookie, { moduleId: 'hello', keyHash: 'b'.repeat(64) });
    expect(active.status).toBe(409);

    await app.request(
      `${REG_URL}/hello/toggle`,
      { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"enabled":false}' },
      env,
    );
    const disabled = await connectRegister(env, cookie, { moduleId: 'hello', keyHash: 'b'.repeat(64) });
    expect(disabled.status).toBe(409);

    const row = db.first<Record<string, unknown>>(
      'SELECT enabled, lifecycle, credential_hash, mode, entry, manifest_json FROM module_registry WHERE id = ?',
      'hello',
    );
    expect(row).toMatchObject({
      enabled: 0,
      lifecycle: 'disabled',
      credential_hash: hash,
      mode: 'connect',
      entry: 'https://bridge.example.com/m/hello/',
    });
    expect(JSON.parse(row!.manifest_json as string)).toMatchObject({ id: 'hello', version: '1.0.0' });
    // 拒绝不伪造记账留痕
    expect(db.query("SELECT action FROM audit_log WHERE action = 'module_connect_registered'")).toEqual([]);
  });

  it('connect 凭证门禁：pending/active 放行 lookup+verify，disabled 两层都 403', async () => {
    const { env, cookie } = await envFor('admin');
    const hash = 'a'.repeat(64);
    await connectRegister(env, cookie, { moduleId: 'hello', keyHash: hash });

    // pending：两段式第①段后仍可拨号做测试连接
    await expect(lookupConnectModule(env.CORE_DB, hash)).resolves.toEqual({ ok: true, moduleId: 'hello' });
    await expect(verifyConnectCredential(env.CORE_DB, 'hello', hash)).resolves.toEqual({
      ok: true,
      moduleId: 'hello',
    });

    // active：保存激活后照常
    await register(env, cookie, {
      id: 'hello',
      enabled: true,
      manifest: helloManifest,
      mode: 'connect',
      entry: 'https://bridge.example.com/m/hello/',
    });
    await expect(lookupConnectModule(env.CORE_DB, hash)).resolves.toEqual({ ok: true, moduleId: 'hello' });
    await expect(verifyConnectCredential(env.CORE_DB, 'hello', hash)).resolves.toEqual({
      ok: true,
      moduleId: 'hello',
    });

    // disabled：停用即吊销连接面（key 仍对也 403）
    await app.request(
      `${REG_URL}/hello/toggle`,
      { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"enabled":false}' },
      env,
    );
    await expect(lookupConnectModule(env.CORE_DB, hash)).resolves.toMatchObject({ ok: false, status: 403 });
    await expect(verifyConnectCredential(env.CORE_DB, 'hello', hash)).resolves.toMatchObject({
      ok: false,
      status: 403,
    });
  });
});

describe('模块启停写端点 POST /toggle（#49）', () => {
  function toggle(
    env: { JWT_PRIVATE_KEY: string; CORE_DB: D1Database },
    cookie: string,
    id: string,
    body: unknown,
  ) {
    return app.request(
      `${REG_URL}/${id}/toggle`,
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      },
      env,
    );
  }

  it('POST /toggle 翻转 enabled 并留痕（真库行 + 真 audit_log）', async () => {
    const { env, db, cookie } = await envFor('admin');
    await register(env, cookie, { id: 'hello', enabled: true, manifest: helloManifest });

    const off = await toggle(env, cookie, 'hello', { enabled: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ id: 'hello', enabled: false, lifecycle: 'disabled' });
    expect(db.first<{ enabled: number; lifecycle: string }>('SELECT enabled, lifecycle FROM module_registry WHERE id = ?', 'hello')).toEqual({
      enabled: 0,
      lifecycle: 'disabled',
    });

    const on = await toggle(env, cookie, 'hello', { enabled: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ id: 'hello', enabled: true, lifecycle: 'active' });
    expect(db.first<{ enabled: number; lifecycle: string }>('SELECT enabled, lifecycle FROM module_registry WHERE id = ?', 'hello')).toEqual({
      enabled: 1,
      lifecycle: 'active',
    });

    expect(db.query('SELECT actor, action, target FROM audit_log ORDER BY id')).toEqual([
      { actor: 'u_admin', action: 'module_upserted', target: 'hello' },
      { actor: 'u_admin', action: 'module_disabled', target: 'hello' },
      { actor: 'u_admin', action: 'module_enabled', target: 'hello' },
    ]);
  });

  it('不存在的模块 404 且不写审计（失败不伪造留痕）', async () => {
    const { env, db, cookie } = await envFor('admin');
    const res = await toggle(env, cookie, 'ghost', { enabled: false });
    expect(res.status).toBe(404);
    expect(db.query('SELECT id FROM audit_log')).toEqual([]);
  });

  it('坏 body 400 且状态不变（缺字段/非布尔/非 JSON 三态）', async () => {
    const { env, db, cookie } = await envFor('admin');
    await register(env, cookie, { id: 'hello', enabled: true, manifest: helloManifest });
    for (const body of ['{}', '{"enabled":"yes"}', 'not json']) {
      expect((await toggle(env, cookie, 'hello', body)).status).toBe(400);
    }
    expect(db.first<{ enabled: number }>('SELECT enabled FROM module_registry WHERE id = ?', 'hello')).toEqual({
      enabled: 1,
    });
  });

  it('授权沿用管理守卫：无会话 401、普通成员 403（模块状态与审计均不受影响）', async () => {
    const { env, db, cookie } = await envFor('user');
    db.run(
      "INSERT INTO module_registry (id, enabled, version, manifest_json) VALUES ('hello', 1, '1.0.0', '{}')",
    );

    const anon = await app.request(
      `${REG_URL}/hello/toggle`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"enabled":false}' },
      env,
    );
    expect(anon.status).toBe(401);

    expect((await toggle(env, cookie, 'hello', { enabled: false })).status).toBe(403);
    expect(db.first<{ enabled: number }>('SELECT enabled FROM module_registry WHERE id = ?', 'hello')).toEqual({
      enabled: 1,
    });
    expect(db.query('SELECT id FROM audit_log')).toEqual([]);
  });
});

/**
 * 运行时装配端点（#349 模式一，决策 #109）：
 * - 门禁沿用管理守卫（普通成员 403），凭证不落库（#165）；
 * - 校验不过不上传（不花用户 CF 额度）；
 * - 成功即走同一条 upsertModule 写落点三列（#348 单一写入口）。
 */
describe('运行时装配端点 POST /api/admin/modules/install（#349）', () => {
  const INSTALL_URL = 'https://t.example/api/admin/modules/install';

  function install(
    env: { JWT_PRIVATE_KEY: string; CORE_DB: D1Database },
    cookie: string,
    body: unknown,
  ) {
    return app.request(
      INSTALL_URL,
      { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
  }

  it('普通成员 403：装配是管理员动作', async () => {
    const { env, cookie } = await envFor('user');
    const res = await install(env, cookie, { npmSpec: 'hello', cfToken: 't', accountId: 'a' });
    expect(res.status).toBe(403);
  });

  it('入参不全 400：缺 cfToken/accountId 不发请求（上传/建路由形态）', async () => {
    const { env, cookie } = await envFor('admin');
    const res = await install(env, cookie, { npmSpec: 'hello', mount: { kind: 'zone', domain: 'team.example.com' } });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid install request' });
  });

  it('zone 挂载：上传 worker + 建 <domain>/m/<id>/* 路由，entry 由系统算（mode=direct）', async () => {
    const { env, db, cookie } = await envFor('admin');
    const { vi } = await import('vitest');
    const tar = await import('./helpers/fake-npm-package');
    const stub = tar.stubNpmFetch({
      'package/manifest.json': JSON.stringify({
        id: 'hello',
        route: '/m/hello',
        runtimes: ['worker'],
        version: '1.2.3',
        permissions: ['storage'],
      }),
      'package/worker.js': 'export default {}',
    });
    vi.stubGlobal('fetch', stub.impl);
    try {
      const res = await install(env, cookie, {
        npmSpec: '@unself/hello@1.2.3',
        cfToken: 'cf-secret-token',
        accountId: 'acc-1',
        // storageLevel 不再是安装参数（PR #421）；带了也应被 schema 忽略
        storageLevel: 'core',
        mount: { kind: 'zone', domain: 'team.example.com' },
      });
      expect(res.status).toBe(201);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ id: 'hello', mode: 'direct', entry: 'https://team.example.com/m/hello/' });
      expect(body).not.toHaveProperty('storage_level');
      expect(JSON.stringify(body)).not.toContain('cf-secret-token');

      const row = db.first<{ mode: string; entry: string | null; credential_hash: string | null }>(
        'SELECT mode, entry, credential_hash FROM module_registry WHERE id = ?',
        'hello',
      );
      expect(row).toEqual({
        mode: 'direct',
        entry: 'https://team.example.com/m/hello/',
        credential_hash: null,
      });
      // 写进注册表的 manifest 快照不含 storage 字段（W1 契约已删，parse 即剪掉）
      const storedManifest = JSON.parse(
        db.first<{ manifest_json: string }>("SELECT manifest_json FROM module_registry WHERE id = 'hello'")!.manifest_json,
      ) as Record<string, unknown>;
      expect(storedManifest).not.toHaveProperty('storage');
      expect(storedManifest).not.toHaveProperty('tables');
      // 审计只记模块 id
      expect(db.first<{ action: string; target: string }>('SELECT action, target FROM audit_log')).toMatchObject({
        action: 'module_upserted',
        target: 'hello',
      });
      expect(JSON.stringify(db.query('SELECT * FROM audit_log'))).not.toContain('cf-secret-token');
      // token 只出现在 CF 那几跳（npm 元数据/tarball 不带 auth）
      expect(stub.calls.filter((c) => c.auth).every((c) => c.url.includes('api.cloudflare.com'))).toBe(true);
      expect(stub.calls.filter((c) => !c.auth).every((c) => !c.url.includes('api.cloudflare.com'))).toBe(true);
      // 路由真被建出来（pattern 是用户挂载的真值，不是装饰）
      const routeCall = stub.calls.find((c) => c.method === 'POST' && c.url.endsWith('/workers/routes'));
      expect(routeCall?.url).toContain('/zones/zone-1/workers/routes');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('workers.dev 挂载：开通脚本子域，entry = <script>.<accountSubdomain>.workers.dev', async () => {
    const { env, db, cookie } = await envFor('admin');
    const { vi } = await import('vitest');
    const tar = await import('./helpers/fake-npm-package');
    const stub = tar.stubNpmFetch({
      'package/manifest.json': JSON.stringify({ id: 'hello', route: '/m/hello', runtimes: ['worker'], version: '1.2.3' }),
      'package/worker.js': 'export default {}',
    });
    vi.stubGlobal('fetch', stub.impl);
    try {
      const res = await install(env, cookie, {
        npmSpec: 'hello',
        cfToken: 'cf-secret-token',
        accountId: 'acc-1',
        mount: { kind: 'workers-dev' },
      });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({
        id: 'hello',
        mode: 'direct',
        entry: 'https://hello.test-subdomain.workers.dev/',
      });
      expect(
        db.first<{ entry: string }>('SELECT entry FROM module_registry WHERE id = ?', 'hello')?.entry,
      ).toBe('https://hello.test-subdomain.workers.dev/');
      expect(stub.calls.some((c) => c.method === 'POST' && c.url.endsWith('/workers/scripts/hello/subdomain'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('我已有地址：只给模块 id + 地址就登记（mode=direct、active、清单是占位；不读包、不碰 CF）', async () => {
    const { env, db, cookie } = await envFor('admin');
    const { vi } = await import('vitest');
    // existing 分支不该发任何网络请求（既不拉 npm，也不调 CF）：一有请求就炸
    const noNetwork = vi.fn(() => {
      throw new Error('existing 登记不该发网络请求');
    });
    vi.stubGlobal('fetch', noNetwork);
    try {
      const res = await install(env, cookie, {
        mount: { kind: 'existing', moduleId: 'hello', entry: 'https://modules.example.com/hello/' },
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        id: string;
        enabled: boolean;
        lifecycle: string;
        mode: string;
        entry: string;
        manifest: { version: string };
      };
      expect(body).toMatchObject({
        id: 'hello',
        enabled: true,
        lifecycle: 'active',
        mode: 'direct',
        entry: 'https://modules.example.com/hello/',
      });
      // 清单停在 0.0.0 占位：版本/图标要等模块自报（existing 当前没有自报通道）
      expect(body.manifest.version).toBe('0.0.0');
      expect(noNetwork).not.toHaveBeenCalled();
      expect(
        db.first<{ mode: string; entry: string; lifecycle: string; version: string; enabled: number }>(
          'SELECT mode, entry, lifecycle, version, enabled FROM module_registry WHERE id = ?',
          'hello',
        ),
      ).toEqual({
        mode: 'direct',
        entry: 'https://modules.example.com/hello/',
        lifecycle: 'active',
        version: '0.0.0',
        enabled: 1,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('我已有地址：缺模块 id 400，不落库', async () => {
    const { env, db, cookie } = await envFor('admin');
    const res = await install(env, cookie, {
      mount: { kind: 'existing', entry: 'https://modules.example.com/hello/' },
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid install request' });
    expect(db.query('SELECT id FROM module_registry')).toEqual([]);
  });

  it('我已有地址：id 已存在 active 行 409，整行不动（不覆盖已装好的模块）', async () => {
    const { env, db, cookie } = await envFor('admin');
    db.run(
      `INSERT INTO module_registry (id, enabled, lifecycle, version, manifest_json, mode, entry) VALUES ('hello', 1, 'active', '1.2.3', '{"id":"hello","version":"1.2.3","runtimes":["worker"],"route":"/m/hello"}', 'direct', 'https://old.example.com/hello/')`,
    );

    const res = await install(env, cookie, {
      mount: { kind: 'existing', moduleId: 'hello', entry: 'https://modules.example.com/hello/' },
    });
    expect(res.status).toBe(409);
    expect(
      db.first<{ entry: string; version: string; lifecycle: string }>(
        'SELECT entry, version, lifecycle FROM module_registry WHERE id = ?',
        'hello',
      ),
    ).toEqual({ entry: 'https://old.example.com/hello/', version: '1.2.3', lifecycle: 'active' });
  });

  it('我已有地址：非 https（公网）拒收，不落库', async () => {
    const { env, db, cookie } = await envFor('admin');
    const res = await install(env, cookie, {
      mount: { kind: 'existing', moduleId: 'hello', entry: 'http://modules.example.com/hello/' },
    });
    expect(res.status).toBe(400);
    expect(db.query('SELECT id FROM module_registry')).toEqual([]);
  });
});

/**
 * 前后端端点对拍（#279 的同一个坑）：客户端单点路径必须真的在服务端路由表里，
 * 否则单测（mock 掉 fetch）全绿、真浏览器 404。曾实锤：记账端点漏写 /admin 段。
 */
describe('「新增模块」端点路径与客户端单点一致（#349）', () => {
  it('ADD_MODULE_PATHS 的每条路径都能在 app.routes 找到（方法与路径同时核对）', async () => {
    const { ADD_MODULE_PATHS } = await import('../web/src/lib/modules-install-paths');
    const routes = app.routes.map((r) => `${r.method} ${r.path}`);
    expect(routes).toContain(`POST ${ADD_MODULE_PATHS.register}`);
    expect(routes).toContain(`GET ${ADD_MODULE_PATHS.status}`);
    expect(routes).toContain(`POST ${ADD_MODULE_PATHS.activate}`);
    expect(routes).toContain(`POST ${ADD_MODULE_PATHS.install}`);
    expect(routes).toContain(`GET ${ADD_MODULE_PATHS.zones}`);
  });
});
