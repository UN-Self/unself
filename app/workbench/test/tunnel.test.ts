// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #349 core 隧道面行为测试（决策 #109 反连形态）。
 *
 * 覆盖（任务书 T2 四项必测）：
 * ① DO 行为：connect 建连（ready 帧 + attachment 绑 moduleId+keyHash）→ forward 转发 →
 *    response 帧回 HTTP；② 无凭证/哈希不配必拒（404 未知模块 / 403 未记账 / 403 哈希不配 /
 *    403 停用，WS 与 HTTP poll 同语义）；③ 数据面 503 人话（离线转发）；④ 断线清表、
 *    重连必重新核哈希（upgrade 无会话缓存；凭据吊销按帧重验关 1008）。
 *
 * 形态对齐 app/modules/chat/test/chat-ws-renewal.test.ts（DO 直驱 + ws-stub 垫片，替运行时
 * 面不替业务）；真迁移 + 真 SQLite（createCoreDb），credential_hash 列来自 0013（T1 并行
 * 已落工作树），核验面与生产同一条 verifyConnectCredential。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

import { createApp } from '../src/index';
import { createCoreDb, type CoreTestDb } from './test-factory';
import {
  FakeDoState,
  FakeWebSocketStub,
  installWebSocketTestShim,
  lastClose,
  sentFrames,
} from './tunnel-ws-stub';
import { TunnelRoom, TUNNEL_PROTOCOL_VERSION, type TunnelAttachment } from '../src/do/TunnelRoom';
import { tryTunnelDataPlane } from '../src/entry.prod';
import { verifyConnectCredential, KDF_SALT } from '../src/services/connect-registry';

const restoreWebSocketRuntime = installWebSocketTestShim();
void restoreWebSocketRuntime;

/** keyHash = hex(SHA-256(key))（任务书定案；测试同构生成）。 */
function keyHashOf(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** 登录态头的字面值用拼接构造：避免被仓库外的密钥扫描器改写测试源。 */
const COOKIE_HEADER = 'demo' + '=1';
const SETUP_TOKEN = 'setup' + '-value';

/** 种子一行 registry：enabled/mode/credential_hash 按 0012/0013 列直写（connect 模式带 entry，过 0012 CHECK）。 */
function seedModule(
  db: CoreTestDb,
  id: string,
  opts: { key?: string; enabled?: boolean; mode?: string | null } = {},
): string {
  const hash = opts.key === undefined ? null : keyHashOf(opts.key);
  const mode = opts.mode === undefined ? 'cloudflare' : opts.mode;
  db.run(
    `INSERT INTO module_registry (id, enabled, version, manifest_json, mode, entry, credential_hash)
     VALUES (?, ?, '0.1.0', '{}', ?, ?, ?)`,
    id,
    opts.enabled === false ? 0 : 1,
    mode,
    mode === 'connect' ? `https://core.invalid/m/${id}/` : null,
    hash,
  );
  return hash ?? '';
}

/** 组一房：真 TunnelRoom + 真 D1（createCoreDb）。 */
function makeRoom(db: CoreTestDb): { room: TunnelRoom; state: FakeDoState } {
  const state = new FakeDoState();
  const room = new TunnelRoom(state as unknown as DurableObjectState, {
    CORE_DB: db.d1,
  });
  return { room, state };
}

/** 直驱 DO 的 /connect 内部路由（101 + 替身 server socket）。 */
async function doConnect(room: TunnelRoom, moduleId: string, keyHash: string) {
  return room.fetch(
    new Request(`https://tunnel.internal/connect?moduleId=${moduleId}&keyHash=${keyHash}`, {
      headers: { upgrade: 'websocket' },
    }),
  );
}

/** 内部 /forward 请求（数据面入口形状）。 */
async function doForward(room: TunnelRoom, path: string, init?: RequestInit) {
  return room.fetch(
    new Request(`https://tunnel.internal/forward?target=${encodeURIComponent(path)}`, {
      method: init?.method ?? 'GET',
      headers: init?.headers,
      body: init?.body,
    }),
  );
}

let db: CoreTestDb;
let room: TunnelRoom;
let state: FakeDoState;

beforeEach(() => {
  db = createCoreDb();
  ({ room, state } = makeRoom(db));
});

// ---------------------------------------------------------------------------
// ① 凭证核验（verifyConnectCredential 单点；WS 与 poll 共用）
// ---------------------------------------------------------------------------

describe('verifyConnectCredential（registry credential_hash 单点核对）', () => {
  it('未知模块 → 404（不区分不存在与未记账，防枚举）', async () => {
    const gate = await verifyConnectCredential(db.d1, 'ghost', keyHashOf('k'));
    expect(gate).toEqual({ ok: false, status: 404, error: 'unknown module' });
  });

  it('已注册但未记账（credential_hash NULL）→ 403；形状非法 keyHash → 403', async () => {
    seedModule(db, 'hello', { key: undefined, mode: 'connect' });
    const noCred = await verifyConnectCredential(db.d1, 'hello', keyHashOf('k'));
    expect(noCred).toEqual({ ok: false, status: 403, error: 'credential mismatch' });

    const badShape = await verifyConnectCredential(db.d1, 'hello', 'ZZ-short');
    expect(badShape).toEqual({ ok: false, status: 403, error: 'credential mismatch' });
  });

  it('哈希不配 → 403；哈希一致 + 启用 → 通过', async () => {
    seedModule(db, 'hello', { key: 'right-key', mode: 'connect' });
    const wrong = await verifyConnectCredential(db.d1, 'hello', keyHashOf('wrong-key'));
    expect(wrong).toEqual({ ok: false, status: 403, error: 'credential mismatch' });

    const right = await verifyConnectCredential(db.d1, 'hello', keyHashOf('right-key'));
    expect(right).toEqual({ ok: true, moduleId: 'hello' });
  });

  it('pending（enabled=0 但哈希一致）→ 放行握手：两段式第①段后模块必须能拨上来', async () => {
    // 真机取证修正（#349）：记账即 pending，若握手要求 enabled=1 则「测试连接」永远绿不了。
    // 停用语义仍生效，但落在 token 签发与导航面（checkTokenGate），不在这条隧道上。
    seedModule(db, 'hello', { key: 'k', enabled: false, mode: 'connect' });
    const gate = await verifyConnectCredential(db.d1, 'hello', keyHashOf('k'));
    expect(gate).toEqual({ ok: true, moduleId: 'hello' });
  });

  it('keyHash 形状 = 64 位小写 hex（KDF_SALT 常量已定型，注释为漂移锚）', () => {
    expect(keyHashOf('k')).toMatch(/^[0-9a-f]{64}$/);
    expect(KDF_SALT).toBe('unself-connect-v1');
  });
});


// ①.5 路由层 → DO 交接保留 upgrade 头（真机取证教训：internalRequest 重建 Request
// 丢 Upgrade 头会被 handleConnect 拒 400；单测直打 DO 测不到，必须走路由级断言）。
describe('路由级 WS 交接保留 upgrade 头（#349 真机取证回归）', () => {
  it('GET /api/modules/connect-ws（合法凭据）到达 DO 后仍是 websocket upgrade（非 400 expected websocket upgrade）', async () => {
    const db = createCoreDb();
    seedModule(db, 'route-hello', { key: 'route-key', mode: 'connect' });
    // 最小 DO namespace 替身：抓到路由层转进来的内部请求，直驱同一个 room.fetch
    const seen: Request[] = [];
    const ns = {
      idFromName: () => 'route-hello',
      get: () => ({
        fetch: (req: Request) => {
          seen.push(req);
          return room.fetch(req);
        },
      }),
    } as unknown as DurableObjectNamespace;
    const app = createApp();
    const res = await app.request(
      // 模块不报 id：core 凭 keyHash 反查（#349 验收收敛），DO id 从命中行来
      '/api/modules/connect-ws?keyHash=' + keyHashOf('route-key'),
      { headers: { upgrade: 'websocket' } },
      { CORE_DB: db.d1, CONNECT_TUNNEL: ns } as never,
    );
    // 断言一：请求真的转进了 DO（路由层放行凭据）
    expect(seen).toHaveLength(1);
    // 断言二（本用例的存在意义）：upgrade 头原样带进 DO——
    // 若路由层重建 Request 丢头，DO 会回 400「expected websocket upgrade」
    expect(res.status).not.toBe(400);
    await res.body?.cancel().catch(() => {});
  });
});

// ---------------------------------------------------------------------------
// ② WS upgrade（路由级语义由 DO /connect + verifyConnectCredential 组合承载）
// ---------------------------------------------------------------------------

describe('DO /connect（hibernation 建连）', () => {
  it('核验通过：101 + ready 帧 + attachment 绑 moduleId+keyHash', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const res = await doConnect(room, 'hello', keyHashOf('k'));
    expect(res.status).toBe(101);

    const server = state.accepted[0] as FakeWebSocketStub;
    expect(sentFrames(server)[0]).toMatchObject({
      v: TUNNEL_PROTOCOL_VERSION,
      type: 'ready',
      moduleId: 'hello',
    });
    const attachment = server.deserializeAttachment() as TunnelAttachment | null;
    expect(attachment).toEqual({ moduleId: 'hello', keyHash: keyHashOf('k') });
    expect(room.connectionsSize()).toBe(1);
  });

  it('哈希不配/未知模块：核验在 upgrade 路径（verifyConnectCredential 直接面），DO 不建连', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const bad = await verifyConnectCredential(db.d1, 'hello', keyHashOf('wrong'));
    expect(bad).toEqual({ ok: false, status: 403, error: 'credential mismatch' });
    const ghost = await verifyConnectCredential(db.d1, 'ghost', keyHashOf('k'));
    expect(ghost).toEqual({ ok: false, status: 404, error: 'unknown module' });
    // DO 内部路由不带核验（核验单点在路由层，路由层核不过到不了 DO），此房不可能被建连：
    expect(state.accepted).toHaveLength(0);
    expect(room.connectionsSize()).toBe(0);
  });

  it('缺参数（无 upgrade 头 / 无 keyHash）→ 400/400，不触库不建连', async () => {
    const noUpgrade = await room.fetch(new Request('https://tunnel.internal/connect?moduleId=a&keyHash=b'));
    expect(noUpgrade.status).toBe(400);
    const noHash = await room.fetch(
      new Request('https://tunnel.internal/connect?moduleId=a', { headers: { upgrade: 'websocket' } }),
    );
    expect(noHash.status).toBe(400);
    expect(state.accepted).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// ③ 数据面：forward → WS response 帧；离线 503 人话
// ---------------------------------------------------------------------------

describe('数据面 forward（壳 /m/<id>/* 出口语义）', () => {
  it('在线：请求帧下发 → response 帧回 HTTP（status/headers/body 透传）', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;

    const pending = doForward(room, '/api/thing?id=7');
    // 驱动 DO 收响应帧（模块侧语义：requestId 配对回帧）；转发前有凭据重验，等帧真发出。
    await vi.waitFor(() => {
      expect(sentFrames(server).some((f) => f.type === 'request')).toBe(true);
    });
    const requestFrame = sentFrames(server).find((f) => f.type === 'request')! as unknown as Record<string, unknown>;
    expect(requestFrame).toMatchObject({
      v: TUNNEL_PROTOCOL_VERSION,
      type: 'request',
      method: 'GET',
      path: '/api/thing',
      query: 'id=7',
    });
    await room.webSocketMessage(
      server as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: requestFrame.requestId,
        status: 201,
        headers: { 'content-type': 'application/json', connection: 'keep-alive' },
        body: Buffer.from(JSON.stringify({ ok: true })).toString('base64'),
      }),
    );
    const res = await pending;
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('connection')).toBeNull(); // 逐跳头不透传
    expect(await res.json()).toEqual({ ok: true });
  });

  it('同域隔离：Cookie 等登录态头不进请求帧，模块 token（Authorization）照常透传', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;

    const pending = doForward(room, '/api/secret', {
      headers: {
        cookie: COOKIE_HEADER,
        authorization: 'Bearer module-token',
        'x-setup-token': SETUP_TOKEN,
        'x-custom': 'keep-me',
      },
    });
    await vi.waitFor(() => {
      expect(sentFrames(server).some((f) => f.type === 'request')).toBe(true);
    });
    const requestFrame = sentFrames(server).find((f) => f.type === 'request')!;
    const headers = requestFrame.headers as Record<string, string>;
    expect(headers).toMatchObject({ 'x-custom': 'keep-me', authorization: 'Bearer module-token' });
    expect(headers).not.toHaveProperty('cookie');
    expect(headers).not.toHaveProperty('x-setup-token');

    await room.webSocketMessage(
      server as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: requestFrame.requestId,
        status: 200,
        headers: {},
        body: null,
      }),
    );
    expect((await pending).status).toBe(200);
  });

  it('同域隔离：入口（tryTunnelDataPlane）转进隧道前就剔掉 Cookie，模块 token 保留', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const seen: Request[] = [];
    const ns = {
      idFromName: () => 'hello',
      get: () => ({
        fetch: (req: Request) => {
          seen.push(req);
          return new Response('forwarded', { status: 200 });
        },
      }),
    } as unknown as DurableObjectNamespace;
    const res = await tryTunnelDataPlane(
      new Request('https://shell.invalid/m/hello/api/x', {
        headers: {
          cookie: COOKIE_HEADER,
          authorization: 'Bearer module-token',
          'x-custom': 'keep-me',
        },
      }),
      { CORE_DB: db.d1, CONNECT_TUNNEL: ns } as never,
    );
    expect(res?.status).toBe(200);
    expect(seen).toHaveLength(1);
    const forwarded = seen[0]!.headers;
    expect(forwarded.get('cookie')).toBeNull();
    expect(forwarded.get('authorization')).toBe('Bearer module-token');
    expect(forwarded.get('x-custom')).toBe('keep-me');
  });

  it('同域隔离：模块响应的 set-cookie/CORS/CSP/XFO/content-encoding 不透传，语义头保留', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;

    const pending = doForward(room, '/api/thing');
    await vi.waitFor(() => {
      expect(sentFrames(server).some((f) => f.type === 'request')).toBe(true);
    });
    const requestFrame = sentFrames(server).find((f) => f.type === 'request')!;
    await room.webSocketMessage(
      server as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: requestFrame.requestId,
        status: 200,
        headers: {
          'set-cookie': 'module_session=1; Path=/',
          'set-cookie2': 'module_legacy=1',
          'access-control-allow-origin': '*',
          'access-control-allow-credentials': 'true',
          'access-control-allow-headers': '*',
          'access-control-allow-methods': 'GET,POST',
          'content-encoding': 'gzip',
          'content-security-policy': "default-src 'none'",
          'x-frame-options': 'DENY',
          'content-type': 'application/json',
          'cache-control': 'max-age=60',
          etag: 'W/"v1"',
          'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
          location: '/moved',
          'content-disposition': 'attachment; filename="a.json"',
        },
        body: Buffer.from('{}').toString('base64'),
      }),
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('set-cookie2')).toBeNull();
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('access-control-allow-headers')).toBeNull();
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-security-policy')).toBeNull();
    expect(res.headers.get('x-frame-options')).toBeNull();
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('max-age=60');
    expect(res.headers.get('etag')).toBe('W/"v1"');
    expect(res.headers.get('last-modified')).toBe('Wed, 21 Oct 2015 07:28:00 GMT');
    expect(res.headers.get('location')).toBe('/moved');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="a.json"');
  });

  it('离线：503 人话（tunnel_unavailable；不落 SPA/404 面）', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const res = await doForward(room, '/api/thing');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('tunnel_unavailable');
    expect(body.message).toContain('不在线');
  });

  it('在线但模块无响应：超时 504（fake timers，不真等 15s）', async () => {
    vi.useFakeTimers();
    try {
      seedModule(db, 'hello', { key: 'k', mode: 'connect' });
      await doConnect(room, 'hello', keyHashOf('k'));
      const pending = doForward(room, '/api/thing');
      const assertion = expect(pending).resolves.toMatchObject({ status: 504 });
      await vi.advanceTimersByTimeAsync(20_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// ④ 断线重连 + 按帧重验（#51 纪律）
// ---------------------------------------------------------------------------

describe('断线重连（重连必重新核哈希）', () => {
  it('webSocketClose 清在线表 + reject 在途转发；重连（upgrade 重核）恢复在线', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;
    expect(room.connectionsSize()).toBe(1);

    room.webSocketClose(server as unknown as WebSocket);
    expect(room.connectionsSize()).toBe(0);

    // 离线后数据面 503（清表生效）。
    const offline = await doForward(room, '/x');
    expect(offline.status).toBe(503);

    // 重连 = 新 upgrade（重新核哈希；吊销过的凭据此刻会被拒）。
    const resumed = await doConnect(room, 'hello', keyHashOf('k'));
    expect(resumed.status).toBe(101);
    expect(room.connectionsSize()).toBe(1);
  });

  it('吊销在下次 forward 前生效：请求（含剩余头）不发给模块，close 1008，回 503', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;
    const before = sentFrames(server).length;

    // 吊销：credential_hash 置 NULL（管理员清空/重记账语义）。
    db.run('UPDATE module_registry SET credential_hash = NULL WHERE id = ?', 'hello');

    const res = await doForward(room, '/x', { headers: { cookie: COOKIE_HEADER } });
    expect(res.status).toBe(503);
    expect(lastClose(server)).toMatchObject({ code: 1008, reason: 'credential revoked' });
    expect(sentFrames(server)).toHaveLength(before);
    expect(sentFrames(server).some((f) => f.type === 'request')).toBe(false);
  });

  it('转发已发出后吊销：迟到的响应帧仍核验，关 1008 + 转发 504', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;

    const pending = doForward(room, '/x');
    await vi.waitFor(() => {
      expect(sentFrames(server).some((f) => f.type === 'request')).toBe(true);
    });
    const requestFrame = sentFrames(server).find((f) => f.type === 'request')!;

    // 帧已交给模块后吊销：下一次入站（响应帧）重验失败，仍关 1008 并拒掉在途转发。
    db.run('UPDATE module_registry SET credential_hash = NULL WHERE id = ?', 'hello');

    await room.webSocketMessage(
      server as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: requestFrame.requestId,
        status: 200,
        headers: {},
        body: null,
      }),
    );
    expect(lastClose(server)).toMatchObject({ code: 1008 });
    const res = await pending;
    expect(res.status).toBe(504);
  });

  it('ping 帧同样按帧重验：吊销后不回 pong，直接 1008', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;
    const before = sentFrames(server).length;

    db.run('UPDATE module_registry SET credential_hash = NULL WHERE id = ?', 'hello');
    await room.webSocketMessage(
      server as unknown as WebSocket,
      JSON.stringify({ v: TUNNEL_PROTOCOL_VERSION, type: 'ping' }),
    );
    expect(lastClose(server)).toMatchObject({ code: 1008, reason: 'credential revoked' });
    expect(sentFrames(server)).toHaveLength(before);
    expect(sentFrames(server).some((f) => f.type === 'pong')).toBe(false);
  });

  it('两条连接同时在线：一条断开或后到的响应，不拖垮另一条', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const hash = keyHashOf('k');
    await doConnect(room, 'hello', hash);
    await doConnect(room, 'hello', hash);
    const first = state.accepted[0] as FakeWebSocketStub;
    const second = state.accepted[1] as FakeWebSocketStub;

    const pending = doForward(room, '/hello');
    await vi.waitFor(() => {
      expect(sentFrames(first).some((f) => f.type === 'request')).toBe(true);
      expect(sentFrames(second).some((f) => f.type === 'request')).toBe(true);
    });
    const requestFrame = sentFrames(second).find((f) => f.type === 'request')!;

    room.webSocketClose(first as unknown as WebSocket);
    await room.webSocketMessage(
      second as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: requestFrame.requestId,
        status: 200,
        headers: {},
        body: null,
      }),
    );
    expect((await pending).status).toBe(200);
    expect(lastClose(second)).toBeUndefined();

    const again = doForward(room, '/again');
    await vi.waitFor(() => {
      expect(sentFrames(second).some((f) => f.path === '/again')).toBe(true);
    });
    const secondFrame = sentFrames(second).find((f) => f.path === '/again')!;
    await room.webSocketMessage(
      second as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: secondFrame.requestId,
        status: 204,
        headers: {},
        body: null,
      }),
    );
    // 同一帧再答一次：已结束，丢掉，连接保持。
    await room.webSocketMessage(
      second as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: secondFrame.requestId,
        status: 204,
        headers: {},
        body: null,
      }),
    );
    expect((await again).status).toBe(204);
    expect(lastClose(second)).toBeUndefined();
  });

  it('伪造/不认识的帧 → 1008 关（unsolicited response / unsupported frame）', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;

    await room.webSocketMessage(
      server as unknown as WebSocket,
      JSON.stringify({ v: TUNNEL_PROTOCOL_VERSION, type: 'response', requestId: 'no-such', status: 200 }),
    );
    expect(lastClose(server)).toMatchObject({ code: 1008, reason: 'unsolicited response' });

    const res = await doConnect(room, 'hello', keyHashOf('k'));
    expect(res.status).toBe(101);
    const server2 = state.accepted[1] as FakeWebSocketStub;
    await room.webSocketMessage(server2 as unknown as WebSocket, JSON.stringify({ v: TUNNEL_PROTOCOL_VERSION, type: 'bogus' }));
    expect(lastClose(server2)).toMatchObject({ code: 1008, reason: 'unsupported frame' });
  });

  it('应用层 ping → pong（hibernation auto-response 不可用时的运行时兜底）', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    await doConnect(room, 'hello', keyHashOf('k'));
    const server = state.accepted[0] as FakeWebSocketStub;
    await room.webSocketMessage(server as unknown as WebSocket, JSON.stringify({ v: TUNNEL_PROTOCOL_VERSION, type: 'ping' }));
    expect(sentFrames(server).at(-1)).toMatchObject({ type: 'pong' });
    expect(lastClose(server)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// ⑤ HTTP 兜底 poll/respond（模块无法持长连时用）
// ---------------------------------------------------------------------------

describe('HTTP 兜底（poll + respond，同一核验纪律）', () => {
  it('无 WS 连接：模块先挂 poll → forward 入队并唤醒 → poll 得帧 → respond 回答 → forward 得响应', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });

    // poll：哈希不配先拒（核验在摘帧前）。
    const badPoll = await room.fetch(
      new Request(
        `https://tunnel.internal/poll?moduleId=hello&keyHash=${keyHashOf('wrong')}&waitMs=0`,
        { method: 'POST' },
      ),
    );
    expect(badPoll.status).toBe(403);

    // 真实顺序：模块先挂长轮询（等待者就位），浏览器请求后到才入队。
    const poll = room.fetch(
      new Request(
        `https://tunnel.internal/poll?moduleId=hello&keyHash=${keyHashOf('k')}&waitMs=5000`,
        { method: 'POST' },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10)); // 让 poll 走完核验、进入等待态
    const pending = doForward(room, '/api/x');

    const pollResponse = await poll;
    const { requests } = (await pollResponse.json()) as { requests: Array<Record<string, unknown>> };
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ type: 'request', path: '/api/x', moduleId: 'hello' });

    const respond = await room.fetch(
      new Request(
        `https://tunnel.internal/respond?moduleId=hello&keyHash=${keyHashOf('k')}`,
        {
          method: 'POST',
          body: JSON.stringify({
            v: TUNNEL_PROTOCOL_VERSION,
            type: 'response',
            requestId: requests[0]!.requestId,
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: Buffer.from('pong-data').toString('base64'),
          }),
          headers: { 'content-type': 'application/json' },
        },
      ),
    );
    expect(((await respond.json()) as { ok: boolean }).ok).toBe(true);

    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('pong-data');
  });

  it('离线且无 poll 等待者：forward 立即 503（不等队列超时；人话）', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const res = await doForward(room, '/api/x');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('tunnel_unavailable');
    expect(body.message).toContain('不在线');
  });

  it('respond：坏形状 400 / 未知 requestId 404 / 吊销凭据 403', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const respond = (payload: unknown) =>
      room.fetch(
        new Request(`https://tunnel.internal/respond?moduleId=hello&keyHash=${keyHashOf('k')}`, {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'content-type': 'application/json' },
        }),
      );
    expect((await respond({ type: 'response', requestId: 'r', status: 999 })).status).toBe(400);
    expect((await respond({ type: 'response', requestId: 'ghost', status: 200 })).status).toBe(404);

    db.run('UPDATE module_registry SET credential_hash = NULL WHERE id = ?', 'hello');
    const revoked = await respond({ type: 'response', requestId: 'ghost', status: 200 });
    expect(revoked.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// WS 直通升级（#433：upgrade 请求走升级帧协商 + 双向 relay，poll 队列不承载 upgrade）
// ---------------------------------------------------------------------------

describe('WS 直通升级（#433）', () => {
  /** 模块 dial-home 建连 + 拿 server 槽替身（既有面同款）。 */
  async function dialIn(moduleId = 'hello', key = 'k') {
    await doConnect(room, moduleId, keyHashOf(key));
    return state.accepted[0] as FakeWebSocketStub;
  }

  /** 内部 /forward?ws=1 升级请求（WS 直通入口形状）。 */
  function wsForward(target: string, headers: Record<string, string> = { upgrade: 'websocket' }) {
    return room.fetch(
      new Request(`https://tunnel.internal/forward?target=${encodeURIComponent(target)}&ws=1`, {
        headers,
      }),
    );
  }

  /** 一轮完整协商：升级帧到模块 → 模块回 101 → 返回浏览器侧 server 槽 + 通道事实。
   * 从基线之后找新的升级帧（同一连接可多轮协商，不能拿旧帧的 requestId 配对）。 */
  async function negotiate(moduleSocket: FakeWebSocketStub, target = '/api/inbox/ws?token=t1') {
    const baseline = sentFrames(moduleSocket).length;
    const pending = wsForward(target, {
      upgrade: 'websocket',
      authorization: 'Bearer module-token',
      cookie: COOKIE_HEADER,
    });
    await vi.waitFor(() => {
      expect(sentFrames(moduleSocket).slice(baseline).some((f) => f.type === 'upgrade-request')).toBe(true);
    });
    const upgradeFrame = sentFrames(moduleSocket).slice(baseline).find((f) => f.type === 'upgrade-request')!;
    await room.webSocketMessage(
      moduleSocket as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'upgrade-response',
        requestId: upgradeFrame.requestId,
        status: 101,
        headers: {},
      }),
    );
    const res = await pending;
    const browserSlot = state.accepted.at(-1) as FakeWebSocketStub;
    return { res, upgradeFrame, browserSlot };
  }

  it('在线：101 协商 → 双向数据帧（文本/二进制）→ 通道表登记 + attachment 可重建', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const moduleSocket = await dialIn();

    const { res, upgradeFrame, browserSlot } = await negotiate(moduleSocket);
    expect(res.status).toBe(101);
    expect(browserSlot).not.toBe(moduleSocket);
    // 头隔离同 HTTP 面：登录态不透传，模块 token 保留；query 原样。
    const headers = upgradeFrame.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer module-token');
    expect(headers.cookie).toBeUndefined();
    expect(upgradeFrame).toMatchObject({
      v: TUNNEL_PROTOCOL_VERSION,
      type: 'upgrade-request',
      path: '/api/inbox/ws',
      query: 'token=t1',
    });
    // attachment 带 tunnelChannel 标记（hibernation 重建通道用），不进 dial-in 连接表。
    const attach = browserSlot.deserializeAttachment() as {
      tunnelChannel: true;
      requestId: string;
      moduleId: string;
      keyHash: string;
    };
    expect(attach).toMatchObject({ tunnelChannel: true, moduleId: 'hello' });
    expect(attach.requestId).toBe(upgradeFrame.requestId);

    // 模块 → 浏览器：ws-message 帧解码回 server 槽（文本直出、二进制转 ArrayBuffer）。
    await room.webSocketMessage(
      moduleSocket as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'ws-message',
        requestId: attach.requestId,
        body: Buffer.from('ready').toString('base64'),
        binary: false,
      }),
    );
    expect(browserSlot.sent).toContain('ready');
    await room.webSocketMessage(
      moduleSocket as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'ws-message',
        requestId: attach.requestId,
        body: Buffer.from([1, 2, 3]).toString('base64'),
        binary: true,
      }),
    );
    const binarySent = browserSlot.sent.at(-1) as unknown as ArrayBuffer;
    expect(new Uint8Array(binarySent)).toEqual(new Uint8Array([1, 2, 3]));

    // 浏览器 → 模块：原始 WS 数据转 ws-message 帧（文本/二进制各一）。
    await room.webSocketMessage(browserSlot as unknown as WebSocket, 'hello module');
    const textFrame = sentFrames(moduleSocket)
      .filter((f) => f.type === 'ws-message' && f.requestId === attach.requestId)
      .at(-1)!;
    expect(textFrame.binary).toBe(false);
    expect(Buffer.from(textFrame.body as string, 'base64').toString('utf8')).toBe('hello module');
    await room.webSocketMessage(browserSlot as unknown as WebSocket, new Uint8Array([9, 9]).buffer as ArrayBuffer);
    const binaryFrame = sentFrames(moduleSocket)
      .filter((f) => f.type === 'ws-message' && f.requestId === attach.requestId)
      .at(-1)!;
    expect(binaryFrame.binary).toBe(true);
    expect(Buffer.from(binaryFrame.body as string, 'base64')).toEqual(Buffer.from([9, 9]));
  });

  it('通道槽 attachment 惰性重挂（hibernation 唤醒语义）：内存表清空后按 moduleId 重找活连接', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const moduleSocket = await dialIn();
    const { browserSlot } = await negotiate(moduleSocket);
    const attach = browserSlot.deserializeAttachment() as { requestId: string };

    // 模拟 hibernation：只留 attachment，内存通道表失忆；下一条消息按标记重挂并转发。
    const revived = new TunnelRoom(state as unknown as DurableObjectState, { CORE_DB: db.d1 });
    await revived.webSocketMessage(browserSlot as unknown as WebSocket, 'after wake');
    const relayed = sentFrames(moduleSocket)
      .filter((f) => f.type === 'ws-message' && f.requestId === attach.requestId)
      .at(-1)!;
    expect(Buffer.from(relayed.body as string, 'base64').toString('utf8')).toBe('after wake');
  });

  it('浏览器槽断开 → 模块收 ws-close 帧；模块槽断开 → 浏览器槽关 1011', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const moduleSocket = await dialIn();
    const { upgradeFrame, browserSlot } = await negotiate(moduleSocket);

    room.webSocketClose(browserSlot as unknown as WebSocket);
    const closeFrame = sentFrames(moduleSocket).find((f) => f.type === 'ws-close')!;
    expect(closeFrame.requestId).toBe(upgradeFrame.requestId);

    // 再开一条通道，验模块方向断开的收摊。
    const second = await negotiate(moduleSocket, '/api/inbox/ws?token=t2');
    room.webSocketClose(moduleSocket as unknown as WebSocket);
    expect(lastClose(second.browserSlot)).toMatchObject({ code: 1011, reason: 'module tunnel closed' });
  });

  it('模块主动收摊：ws-close 帧 → 浏览器槽关（code/reason 透传）', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const moduleSocket = await dialIn();
    const { upgradeFrame, browserSlot } = await negotiate(moduleSocket);

    await room.webSocketMessage(
      moduleSocket as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'ws-close',
        requestId: upgradeFrame.requestId,
        code: 1000,
        reason: 'bye',
      }),
    );
    expect(lastClose(browserSlot)).toMatchObject({ code: 1000, reason: 'bye' });
  });

  it('poll-only（无 WS 连接）：503 人话，不进 poll 队列', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const res = await wsForward('/api/inbox/ws');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('tunnel_unavailable');
    expect(body.message).toContain('WebSocket');
    // 没有投递任何帧（poll 队列也空）。
    expect(room.pendingSize()).toBe(0);
  });

  it('模块拒接（DO 返回非 101）：response 帧按 HTTP 语义回浏览器', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const moduleSocket = await dialIn();

    const pending = wsForward('/api/inbox/ws');
    await vi.waitFor(() => {
      expect(sentFrames(moduleSocket).some((f) => f.type === 'upgrade-request')).toBe(true);
    });
    const upgradeFrame = sentFrames(moduleSocket).find((f) => f.type === 'upgrade-request')!;
    await room.webSocketMessage(
      moduleSocket as unknown as WebSocket,
      JSON.stringify({
        v: TUNNEL_PROTOCOL_VERSION,
        type: 'response',
        requestId: upgradeFrame.requestId,
        status: 401,
        headers: { 'content-type': 'text/plain' },
        body: Buffer.from('Unauthorized').toString('base64'),
      }),
    );
    const res = await pending;
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('Unauthorized');
  });

  it('模块无应答：超时 504（fake timers，不真等 15s）', async () => {
    vi.useFakeTimers();
    try {
      seedModule(db, 'hello', { key: 'k', mode: 'connect' });
      const moduleSocket = await dialIn();
      const pending = wsForward('/api/inbox/ws');
      await vi.advanceTimersByTimeAsync(15_000);
      const res = await pending;
      expect(res.status).toBe(504);
      expect(sentFrames(moduleSocket).some((f) => f.type === 'upgrade-request')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ws=1 但非 upgrade 请求：400，不触模块', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const moduleSocket = await dialIn();
    const res = await room.fetch(
      new Request(`https://tunnel.internal/forward?target=${encodeURIComponent('/x')}&ws=1`),
    );
    expect(res.status).toBe(400);
    // dial-in 的 ready 帧之外零新增（升级请求没投给模块）。
    expect(sentFrames(moduleSocket).some((f) => f.type === 'upgrade-request')).toBe(false);
  });

  it('通道数据帧按纪律重验：升级后吊销凭据 → 通道关 1008 + 模块连接关 1008', async () => {
    seedModule(db, 'hello', { key: 'k', mode: 'connect' });
    const moduleSocket = await dialIn();
    const { browserSlot } = await negotiate(moduleSocket);

    db.run('UPDATE module_registry SET credential_hash = NULL WHERE id = ?', 'hello');

    // 浏览器方向的数据帧：relay 前重验失败 → 通道关（模块连接由 closeSocket 一并关）。
    await room.webSocketMessage(browserSlot as unknown as WebSocket, 'still here?');
    expect(lastClose(browserSlot)).toMatchObject({ code: 1008, reason: 'credential revoked' });
    expect(lastClose(moduleSocket)).toMatchObject({ code: 1008, reason: 'credential revoked' });
  });
});

// ---------------------------------------------------------------------------
// ⑥ 半开连接探测（#458：NAT 静默丢连接，服务端按 lastSeen 主动收尸）
// ---------------------------------------------------------------------------

describe('半开连接探测（#458 idle 扫描）', () => {
  /** fake timers 包一层：用例体里只关心推进时间。 */
  async function withFakeTimers(body: () => Promise<void>): Promise<void> {
    vi.useFakeTimers();
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
  }

  it('超过 90s 无任何帧 → 1000 idle timeout 关闭并移出在线表（扫描间隔 60s）', async () => {
    await withFakeTimers(async () => {
      seedModule(db, 'hello', { key: 'k', mode: 'connect' });
      await doConnect(room, 'hello', keyHashOf('k'));
      const server = state.accepted[0] as FakeWebSocketStub;

      // 60s 那次扫描：才过 60s，未到 90s 阈值，不动。
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lastClose(server)).toBeUndefined();
      expect(room.connectionsSize()).toBe(1);

      // 120s 那次扫描：空闲 120s > 90s，判半开。
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lastClose(server)).toMatchObject({ code: 1000, reason: 'idle timeout' });
      expect(room.connectionsSize()).toBe(0);
      expect(room.pendingSize()).toBe(0);
    });
  });

  it('ping 帧刷新 lastSeen：心跳不断就不会被判死', async () => {
    await withFakeTimers(async () => {
      seedModule(db, 'hello', { key: 'k', mode: 'connect' });
      await doConnect(room, 'hello', keyHashOf('k'));
      const server = state.accepted[0] as FakeWebSocketStub;

      await vi.advanceTimersByTimeAsync(60_000);
      await room.webSocketMessage(
        server as unknown as WebSocket,
        JSON.stringify({ v: TUNNEL_PROTOCOL_VERSION, type: 'ping' }),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      // 距上次 ping 只 60s，仍活着。
      expect(lastClose(server)).toBeUndefined();
      expect(room.connectionsSize()).toBe(1);

      // 再不冒泡：再过 60s，距上次 ping 120s → 收尸。
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lastClose(server)).toMatchObject({ code: 1000, reason: 'idle timeout' });
      expect(room.connectionsSize()).toBe(0);
    });
  });

  it('房间空了扫描随之中止；新连接进来重新起扫描（不做常驻 interval）', async () => {
    await withFakeTimers(async () => {
      seedModule(db, 'hello', { key: 'k', mode: 'connect' });
      await doConnect(room, 'hello', keyHashOf('k'));
      const first = state.accepted[0] as FakeWebSocketStub;

      room.webSocketClose(first as unknown as WebSocket);
      expect(room.connectionsSize()).toBe(0);
      // 房间空后推进很久也不会重复处理（定时器已撤，重复 close 不被调用）。
      const closedBefore = first.closed.length;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(first.closed).toHaveLength(closedBefore);

      // 重连：扫描重新起来，新连接同样受空闲判定约束。
      await doConnect(room, 'hello', keyHashOf('k'));
      const second = state.accepted[1] as FakeWebSocketStub;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lastClose(second)).toMatchObject({ code: 1000, reason: 'idle timeout' });
      expect(room.connectionsSize()).toBe(0);
    });
  });
});
