// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';

import { ExportBundleSchema } from '@unself/contracts';

import app from '../src/index';

// 隔离网络破坏用例（零网络红测）：每个测试后还原全局 stub。
afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * #71 测试：真实 ES256 keypair + 部署期注入的 CORE_JWKS_JSON（B 方案本地验签，零运行时网络）。
 * 存储面（#248 收敛（a)）：hello 落点 core，计数经 **Core API 代理**（Service Binding CORE_API）——
 * 这里替身的边界是 **HTTP 形状**（core-api 的 /api/module-api/storage/* 契约），不是 SQL：
 * 代理侧 SQL 由 app/workbench/test/module-api.test.ts（真路由 + 真 SQLite）裁决，
 * 本测试只断言「模块发了什么请求、带了谁的身份、如何解释响应」——同一协议两张皮互为免疫。
 * 验收链路：hello 计数读写、模块 token 原样转交（权限只信服务端）、生命周期骨架。
 */

/** core-api 代理替身：真 KV 语义 + 请求记录（形状对齐 app/workbench/src/routes/module-api.ts）。 */
function makeCoreApiStub() {
  const kv = new Map<string, string>();
  const calls: Array<{ method: string; path: string; auth?: string; body?: unknown }> = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path: url.pathname, auth: headers.authorization, body });
    const m = /^\/api\/module-api\/storage\/(.*)$/.exec(url.pathname);
    if (!m) return Response.json({ error: 'not found' }, { status: 404 });
    const key = decodeURIComponent(m[1] ?? '');
    if (key === '') return Response.json({ keys: [...kv.keys()].sort() });
    if (method === 'GET') {
      if (!kv.has(key)) return Response.json({ error: 'key not found' }, { status: 404 });
      return Response.json({ key, value: kv.get(key) });
    }
    if (method === 'PUT') {
      kv.set(key, String((body as { value?: unknown })?.value ?? ''));
      return Response.json({ ok: true });
    }
    if (method === 'DELETE') {
      kv.delete(key);
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'method not allowed' }, { status: 405 });
  };
  return { fetch, kv, calls } as unknown as { fetch: Fetcher['fetch']; kv: Map<string, string>; calls: Array<{ method: string; path: string; auth?: string; body?: unknown }> };
}

let privateKey: CryptoKey;
let kid: string;

/** 造 aud=hello 的合法模块 token。 */
async function makeToken(overrides: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ iss: 'https://core.example', sub: 'u_1', aud: 'hello', name: '黄一', email: 'huang@example.com', ...overrides })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

/** 每次测试生成真实 ES256 密钥对；CORE_JWKS_JSON 注入 env（§5.2 B 方案：本地验签，不 stub、不发起任何网络）。 */
async function envFor(): Promise<{
  CORE_API: Fetcher;
  MODULE_ID: string;
  CORE_JWKS_JSON: string;
  stub: ReturnType<typeof makeCoreApiStub>;
}> {
  const pair = await generateKeyPair('ES256', { extractable: true });
  privateKey = pair.privateKey;
  const publicJwk = await exportJWK(pair.publicKey);
  kid = await calculateJwkThumbprint(publicJwk);
  const coreJwksJson = JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'ES256' }] });
  const stub = makeCoreApiStub();
  return {
    CORE_API: stub as unknown as Fetcher,
    MODULE_ID: 'hello',
    CORE_JWKS_JSON: coreJwksJson,
    stub,
  };
}

describe('module-hello（#13 垂直切片载体）', () => {
  it('GET /api/health 保持可用', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
  });

  it('缺 MODULE_ID（部署不完整，如未注入 vars/未握手）→ 503 且 error=module id not provisioned', async () => {
    const env = await envFor();
    const token = await makeToken();
    const res = await app.request('https://m.example/api/count', {
      headers: { authorization: `Bearer ${token}` },
    }, { CORE_API: env.CORE_API, CORE_JWKS_JSON: env.CORE_JWKS_JSON });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe('module id not provisioned');
  });

  it('缺 CORE_JWKS_JSON（其余 env 正常）→ 503 且 error=jwks not provisioned', async () => {
    const env = await envFor();
    const token = await makeToken();
    const res = await app.request('https://m.example/api/count', {
      headers: { authorization: `Bearer ${token}`, 'x-request-id': 'req-no-jwks' },
    }, { CORE_API: env.CORE_API });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; requestId?: string };
    expect(body.error).toBe('jwks not provisioned');
    expect(body.requestId).toBe('req-no-jwks');
  });

  it('本地验签零网络：fetch 全局破坏（抛错）下合法 token 仍 200 且 fetch 零调用', async () => {
    const env = await envFor();
    const token = await makeToken();
    const fetchSpy = vi.fn(() => {
      throw new Error('network must not be used');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const res = await app.request('https://m.example/api/count', {
      headers: { authorization: `Bearer ${token}` },
    }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ count: 0 });
    // B 方案零运行时网络：验签路径不得触碰 fetch。
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it('无 Bearer 的 /api/count 回 401（人话 + requestId）', async () => {
    const env = await envFor();
    const res = await app.request('https://m.example/api/count', {}, env);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string; requestId?: string };
    expect(body.error).not.toMatch(/jose|jwt/i);
  });

  it('aud≠hello 的 token 被拒（aud 锁定，§5.2 防跨模块重放）', async () => {
    const env = await envFor();
    const token = await makeToken({ aud: 'other-module' });
    const res = await app.request('https://m.example/api/count', { headers: { authorization: `Bearer ${token}` } }, env);
    expect(res.status).toBe(401);
  });

  it('GET /api/count 初始为 0；POST +1 后刷新持久（验收 1）', async () => {
    const env = await envFor();
    const token = await makeToken();
    const headers = { authorization: `Bearer ${token}` };

    const initial = await app.request('https://m.example/api/count', { headers }, env);
    expect(await initial.json()).toEqual({ count: 0 });

    const inc = await app.request('https://m.example/api/count', { method: 'POST', headers }, env);
    expect(await inc.json()).toEqual({ count: 1 });

    // 刷新持久（同一存储再读）
    const again = await app.request('https://m.example/api/count', { headers }, env);
    expect(await again.json()).toEqual({ count: 1 });
  });

  it('计数写入经 Core API 代理落在 hello 子域，且原样转交模块 token（权限只信服务端）', async () => {
    const env = await envFor();
    const token = await makeToken();
    await app.request('https://m.example/api/count', { method: 'POST', headers: { authorization: `Bearer ${token}` } }, env);
    // 代理侧数据：counter=1（键值为模块子域裸键，落 module_kv(module_id='hello', key='counter')）
    expect(env.stub.kv.get('counter')).toBe('1');
    // 调用形状：PUT /api/module-api/storage/counter，Bearer 是**本请求的模块 token**（core-api 据此裁决权限）
    const put = env.stub.calls.find((c) => c.method === 'PUT');
    expect(put?.path).toBe('/api/module-api/storage/counter');
    expect(put?.auth).toBe(`Bearer ${token}`);
    expect(put?.body).toEqual({ value: '1' });
    // 存与取都经代理（模块侧零直连数据库：无 D1 绑定可用）
    expect(env.stub.calls.some((c) => c.method === 'GET')).toBe(true);
  });

  it('身份行数据源：claims 姓名/邮箱真值只能来自服务端验签通过的 token（签名载荷不可篡改）', async () => {
    const env = await envFor();
    const token = await makeToken(); // 真实 ES256 签名，payload 含 name=黄一 / email=huang@example.com

    // 正签 token：服务端真实验签（jose + JWKS）通过——验签接受的 claims 即签名载荷。
    const ok = await app.request('https://m.example/api/count', {
      headers: { authorization: `Bearer ${token}` },
    }, env);
    expect(ok.status).toBe(200);

    // 同一签名换 payload（姓名/邮箱被改写，其余字段不变）：签名不再匹配，服务端必须拒绝。
    // 证明身份行可展示的 claims（姓名/邮箱）不能由客户端任意注入，只能来自签发方签名过的 token。
    const [header, payloadB64, signature] = token.split('.');
    const payload = JSON.parse(
      Buffer.from(payloadB64!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const forged = `${header}.${Buffer.from(
      JSON.stringify({ ...payload, name: '黑客', email: 'evil@example.com' }),
    ).toString('base64url')}.${signature}`;
    const forgedRes = await app.request('https://m.example/api/count', {
      headers: { authorization: `Bearer ${forged}` },
    }, env);
    expect(forgedRes.status).toBe(401);
  });

  it('GET /life/export 带有效 token → 200 且形状过 ExportBundleSchema 解析（喂活 lifecycle-schema.ts）', async () => {
    const env = await envFor();
    const token = await makeToken();
    const headers = { authorization: `Bearer ${token}` };
    await app.request('https://m.example/api/count', { method: 'POST', headers }, env);
    const res = await app.request('https://m.example/life/export', { headers }, env);
    expect(res.status).toBe(200);
    // 形状以机器校验契约为准（§5.4）：parse 即校验（version/moduleId/exportedAt/tables/files）
    const bundle = ExportBundleSchema.parse(await res.json());
    expect(bundle.version).toBe(1);
    expect(bundle.moduleId).toBe('hello');
    expect(bundle.tables.module_kv?.rows).toEqual([{ key: 'counter', value: '1' }]);
    expect(bundle.files).toEqual([]);
  });

  it('匿名调 /life/export、/life/purge → 401 人话（#45 遗留项②，与 count 路由同规）', async () => {
    const env = await envFor();
    for (const [method, path] of [
      ['GET', '/life/export'],
      ['POST', '/life/purge'],
    ] as const) {
      const res = await app.request(`https://m.example${path}`, { method }, env);
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error).not.toMatch(/jose|jwt/i);
    }
  });

  it('POST /life/purge 清空模块子域数据', async () => {
    const env = await envFor();
    const token = await makeToken();
    const headers = { authorization: `Bearer ${token}` };
    await app.request('https://m.example/api/count', { method: 'POST', headers }, env);
    const purge = await app.request('https://m.example/life/purge', { method: 'POST', headers }, env);
    expect(await purge.json()).toEqual({ ok: true });
    const after = await app.request('https://m.example/api/count', { headers }, env);
    expect(await after.json()).toEqual({ count: 0 });
  });

  it('模块页包含身份行/计数/+1 骨架（验收 2/3 的 UI 面）', async () => {
    const res = await app.request('https://m.example/');
    const html = await res.text();
    expect(html).toContain('id="who"');
    expect(html).toContain('id="email"');
    expect(html).toContain('+1');
    expect(html).toContain('createModuleSDK');
    expect(html).toContain('viewport');
    // 身份行数据源接线：token claims 经 decodeContext 填入 who/email（与上一条验签用例呼应）。
    expect(html).toContain('sdk.decodeContext');
    expect(html).toContain('claims.name ?? claims.sub');
    expect(html).toContain('claims.email');
  });

  it('页面内 fetch/import 不用根相对路径（部署挂载在 /m/<id>/ 子路径，#14 装配前提）', async () => {
    const res = await app.request('https://m.example/');
    const html = await res.text();
    // 根相对路径在 /m/hello/ 子路径下会逃逸出模块前缀（打到实例根），必须用相对路径
    expect(html).not.toMatch(/fetch\(['"]\/api\//);
    expect(html).not.toMatch(/from ['"]\/sdk\//);
    // 相对路径形式存在（页面在 /m/hello/ 下解析为 /m/hello/api/count）
    expect(html).toMatch(/fetch\(['"]api\/count['"]/);
    expect(html).toMatch(/from ['"]\.\/sdk\/module-sdk\.esm\.js['"]/);
  });
});

/**
 * U8（#349）greeting 闭环：设 greeting → 模块 /api/greeting 返回新值。
 * CORE_API 替身扩 /api/module-api/config 形状（{ config, values }，同 workbench 端点契约）；
 * node 态（无 binding）用全局 fetch 替身假 core，断言请求 URL 带 keyHash=hex(SHA-256(key))。
 */
describe('GET /api/greeting（U8 模块可配置选项）', () => {
  /** CORE_API 替身补 /api/module-api/config 形状（config + 可变 values）。 */
  function stubConfig(stub: ReturnType<typeof makeCoreApiStub>, values: Record<string, unknown>): void {
    const rawFetch = stub.fetch.bind(stub);
    (stub as { fetch: unknown }).fetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === '/api/module-api/config') {
        // config 调用同记进 calls（Bearer 转交断言与 storage 调用同一记录面）
        stub.calls.push({
          method: init?.method ?? 'GET',
          path: url.pathname,
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
        });
        return Response.json({
          config: [{ key: 'greeting', label: '问候语', type: 'string', required: true, default: 'Hello' }],
          values,
        });
      }
      return rawFetch(input, init);
    };
  }

  it('设 greeting → 返回新值；values 清空 → 声明 default（闭环+取值链）', async () => {
    const env = await envFor();
    const token = await makeToken();
    const headers = { authorization: `Bearer ${token}` };

    // ① 部署者在工作台设了 greeting='你好呀' → 模块返回新值（闭环）
    stubConfig(env.stub, { greeting: '你好呀' });
    const set = await app.request('https://m.example/api/greeting', { headers }, env);
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ greeting: '你好呀' });
    // token 原样转交（config 也是权限面：Bearer = 本请求的模块 token）
    expect(env.stub.calls.some((c) => c.auth === `Bearer ${token}`)).toBe(true);

    // ② 值被清 → 声明 default 兜底
    stubConfig(env.stub, {});
    const cleared = await app.request('https://m.example/api/greeting', { headers }, env);
    expect(await cleared.json()).toEqual({ greeting: 'Hello' });
  });

  it('无 Bearer（worker 态）→ 401（同 /api/count 门禁规）', async () => {
    const env = await envFor();
    stubConfig(env.stub, {});
    const res = await app.request('https://m.example/api/greeting', {}, env);
    expect(res.status).toBe(401);
  });

  it('node 态（无 binding）：keyHash 即凭证，URL 带 hex(SHA-256(key))；缺 env → 503', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/api/module-api/config');
      expect(url.searchParams.get('keyHash')).toMatch(/^[0-9a-f]{64}$/);
      return Response.json({ config: [], values: { greeting: '哈希轨' } });
    }));
    const prevUrl = process.env.UNSELF_CORE_URL;
    const prevKey = process.env.UNSELF_MODULE_KEY;
    try {
      process.env.UNSELF_CORE_URL = 'https://core.example.com/';
      process.env.UNSELF_MODULE_KEY = 'node-track-key';
      // env 显式空对象（Hono 的 app.request env 非缺省 {}；worker 态用例由 envFor 供）
      const res = await app.request('https://m.example/api/greeting', {}, {});
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ greeting: '哈希轨' });
      // 缺 env → 503（零依赖自检形态：config 不可用要人话，不白屏）
      process.env.UNSELF_CORE_URL = '';
      const unavailable = await app.request('https://m.example/api/greeting', {}, {});
      expect(unavailable.status).toBe(503);
    } finally {
      process.env.UNSELF_CORE_URL = prevUrl;
      process.env.UNSELF_MODULE_KEY = prevKey;
      vi.unstubAllGlobals();
    }
  });
});
