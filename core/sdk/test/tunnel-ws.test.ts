// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #433 隧道 WS 直通的模块侧行为测试：core 发 upgrade-request 帧 → 模块内 DO 照常
 * `WebSocketPair` + accept + 101（无真 socket，数据面走 ws-message/ws-close 帧）。
 *
 * 覆盖：① 101 协商 + DO 建连即发的 ready 帧按序转出；② 双向数据（文本/二进制、base64）；
 * ③ 模块 handler 非 101（426）转普通 response 帧；④ ws-close 帧 → DO 收 webSocketClose；
 * ⑤ 隧道断开 → 全部虚拟通道收摊。
 * DO 直驱不替业务：替的只有反连接口（FakeSocket），与 host.test.ts 同款。
 */
import { describe, expect, it } from 'vitest';

import { startDialHome, type StartDialHomeOptions, type WebSocketLike } from '../src/host.js';
import type { DurableObjectClass, WorkersDurableObjectState, WorkersWebSocket } from '../src/do-runtime.js';

/** workers 面（模块源码里由 @cloudflare/workers-types 提供；sdk 测试环境最小声明）。 */
declare const WebSocketPair: { new (): { 0: unknown; 1: unknown } };

/** 101 + webSocket 的 workers 语义 Response（运行时由 do-runtime 的 PatchedResponse 承接）。 */
function upgradeResponse(client: unknown): Response {
  return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
}

/** 假 WebSocket：记录 send/close，测试用 emit 模拟 core 侧推帧（host.test.ts 同款）。 */
class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readonly url: string;
  sent: string[] = [];
  closed = false;
  private listeners: Record<string, Array<(event?: { data?: unknown }) => void>> = {};

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }

  addEventListener(type: string, handler: (event?: { data?: unknown }) => void): void {
    (this.listeners[type] ??= []).push(handler);
  }

  emit(type: string, event?: { data?: unknown }): void {
    for (const handler of this.listeners[type] ?? []) handler(event);
  }
}

/** 测试 DO：收 upgrade 建 WS（同 chat UserInbox 的头检查 + pair + accept + 立发 ready）。 */
class InboxDo {
  static instances: InboxDo[] = [];
  readonly messages: Array<string | ArrayBuffer> = [];
  readonly closed: Array<{ code: number; reason: string; wasClean: boolean }> = [];

  constructor(
    readonly state: WorkersDurableObjectState,
    _env: Record<string, unknown>,
  ) {
    InboxDo.instances.push(this);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/api/inbox/ws') return new Response('not found', { status: 404 });
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [unknown, WorkersWebSocket];
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ user: 'u1' });
    server.send(JSON.stringify({ protocolVersion: 1, type: 'ready' }));
    return upgradeResponse(client);
  }

  async webSocketMessage(_ws: WorkersWebSocket, message: string | ArrayBuffer): Promise<void> {
    this.messages.push(message);
    // 回显一条，验证模块 → 浏览器方向。
    _ws.send(typeof message === 'string' ? `echo:${message}` : new Uint8Array([7]));
  }

  async webSocketClose(_ws: WorkersWebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    this.closed.push({ code, reason, wasClean });
  }
}

/** 组帧辅助。 */
function frameOf(sent: string[], type: string): Record<string, unknown> | undefined {
  return sent.map((raw) => JSON.parse(raw) as Record<string, unknown>).find((f) => f.type === type);
}

/** 让出若干轮宏任务（host.test.ts 同款）。 */
async function settle(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((r) => setTimeout(r, 0));
}

/** 标准装配：DO 经 env.INBOX 转发（模块 handler 同 chat 的 do-bridge 形态）。 */
function setup(overrides: Partial<StartDialHomeOptions> = {}) {
  FakeSocket.instances = [];
  InboxDo.instances = [];
  const handle = startDialHome({
    coreUrl: 'https://core.example.com/',
    moduleKey: 'super-secret-key',
    moduleAddr: '127.0.0.1:0',
    handler: (request, env) => {
      const url = new URL(request.url);
      if (url.pathname === '/api/inbox/ws') {
        const ns = env.INBOX as unknown as {
          idFromName: (name: string) => string;
          get: (id: string) => { fetch: (req: Request) => Promise<Response> };
        };
        return ns.get(ns.idFromName('user:1')).fetch(request);
      }
      return new Response('not found', { status: 404 });
    },
    moduleEnv: { durableObjects: { INBOX: InboxDo as unknown as DurableObjectClass } },
    webSocketImpl: FakeSocket as unknown as new (url: string) => WebSocketLike,
    sleep: async () => {
      await new Promise((r) => setTimeout(r, 0));
    },
    backoffBaseMs: 100,
    backoffMaxMs: 400,
    ...overrides,
  });
  return { handle };
}

describe('隧道心跳（#458 应用层 ping 保活）', () => {
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const pingCount = (socket: FakeSocket): number =>
    socket.sent.filter((raw) => JSON.parse(raw).type === 'ping').length;

  it('ready 后每 heartbeatIntervalMs 发 ping 帧（{ v: 1, type: \'ping\' }）', async () => {
    const { handle } = setup({ heartbeatIntervalMs: 16 });
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    expect(socket.sent).toHaveLength(0);

    await wait(16 * 3.5);
    expect(frameOf(socket.sent, 'ping')).toEqual({ v: 1, type: 'ping' });
    expect(pingCount(socket)).toBeGreaterThanOrEqual(2);
    handle.stop();
  });

  it('发出 ping 后 2 倍间隔内没有任何入站帧：判死、主动 close、既有循环重连', async () => {
    const { handle } = setup({ heartbeatIntervalMs: 16 });
    await settle();
    const first = FakeSocket.instances[0]!;
    first.emit('message', { data: JSON.stringify({ type: 'ready' }) });

    // t=16 发 ping 并设 t=48 的看门狗；静默到 48 判死。
    await wait(40);
    expect(first.closed).toBe(false);
    await wait(40);
    expect(first.closed).toBe(true);

    // close 事件 → settle → 既有 while 循环立刻重连（干净断开不惩罚）。
    await wait(30);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
    handle.stop();
  });

  it('pong（或任意业务帧）算活着：看门狗撤销，连接不主动关', async () => {
    const { handle } = setup({ heartbeatIntervalMs: 16 });
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });

    // 一直有入站帧（间隔小于 2 倍心跳）：连接不该被自己关掉。
    for (let i = 0; i < 6; i += 1) {
      await wait(16);
      socket.emit('message', {
        data: JSON.stringify(
          i % 2 === 0
            ? { v: 1, type: 'pong' }
            : { v: 1, type: 'request', requestId: 'r1', method: 'GET', path: '/health', query: '', headers: {}, body: null },
        ),
      });
    }
    expect(pingCount(socket)).toBeGreaterThanOrEqual(3);
    expect(socket.closed).toBe(false);
    handle.stop();
  });

  it('stop() 停表：之后不再发 ping，也不留悬挂 timer', async () => {
    const { handle } = setup({ heartbeatIntervalMs: 16 });
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await wait(20);
    expect(pingCount(socket)).toBeGreaterThanOrEqual(1);
    const before = pingCount(socket);

    handle.stop();
    await wait(80);
    expect(pingCount(socket)).toBe(before);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('error 事件同样清心跳：旧连接不再发 ping', async () => {
    const { handle } = setup({ heartbeatIntervalMs: 16 });
    await settle();
    const first = FakeSocket.instances[0]!;
    first.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await wait(20);
    expect(pingCount(first)).toBeGreaterThanOrEqual(1);

    // 出错 → settle reject → 退避后重连；旧连接的心跳必须已停。
    first.emit('error');
    await wait(200);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
    expect(pingCount(first)).toBe(1);
    handle.stop();
  });
});

describe('隧道 WS 直通（#433 模块侧虚拟桥）', () => {
  it('101 协商：upgrade-request → DO pair/accept → ready 帧按序转出 + upgrade-response 101', async () => {
    const { handle } = setup();
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    socket.emit('message', {
      data: JSON.stringify({
        v: 1,
        type: 'upgrade-request',
        requestId: 'up-1',
        path: '/api/inbox/ws',
        query: 'token=t1',
        headers: {},
      }),
    });
    await settle();

    // DO 建连即发的 ready 先出（attachVirtualSink 冲队），随后 upgrade-response 101。
    const readyFrame = frameOf(socket.sent, 'ws-message');
    expect(readyFrame).toMatchObject({ v: 1, type: 'ws-message', requestId: 'up-1', binary: false });
    expect(Buffer.from(String(readyFrame!.body), 'base64').toString('utf8')).toContain('"type":"ready"');
    const upgradeResponse = frameOf(socket.sent, 'upgrade-response');
    expect(upgradeResponse).toMatchObject({ v: 1, type: 'upgrade-response', requestId: 'up-1', status: 101 });
    expect(InboxDo.instances).toHaveLength(1);
    handle.stop();
  });

  it('双向数据：ws-message 帧进 DO（文本/二进制解码），DO 回显转帧出', async () => {
    const { handle } = setup();
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    socket.emit('message', {
      data: JSON.stringify({ v: 1, type: 'upgrade-request', requestId: 'up-1', path: '/api/inbox/ws', query: '', headers: {} }),
    });
    await settle();
    const inbox = InboxDo.instances[0]!;

    // 浏览器 → 模块：文本帧解码回 utf8 字符串。
    socket.emit('message', {
      data: JSON.stringify({
        v: 1,
        type: 'ws-message',
        requestId: 'up-1',
        body: Buffer.from('hello').toString('base64'),
        binary: false,
      }),
    });
    await settle();
    expect(inbox.messages).toEqual(['hello']);
    // 模块 → 浏览器：DO 的回显转 ws-message 帧。
    const echo = socket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((f) => f.type === 'ws-message')
      .at(-1)!;
    expect(Buffer.from(String(echo.body), 'base64').toString('utf8')).toBe('echo:hello');

    // 二进制：进解码为 ArrayBuffer、出转 binary 帧。
    socket.emit('message', {
      data: JSON.stringify({
        v: 1,
        type: 'ws-message',
        requestId: 'up-1',
        body: Buffer.from([1, 2, 3]).toString('base64'),
        binary: true,
      }),
    });
    await settle();
    const binaryIn = inbox.messages.at(-1) as ArrayBuffer;
    expect(new Uint8Array(binaryIn)).toEqual(new Uint8Array([1, 2, 3]));
    const binaryEcho = socket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((f) => f.type === 'ws-message')
      .at(-1)!;
    expect(binaryEcho.binary).toBe(true);
    expect(Buffer.from(String(binaryEcho.body), 'base64')).toEqual(Buffer.from([7]));
    handle.stop();
  });

  it('DO 拒接（Upgrade 头不达即 426）：非 101 转普通 response 帧回 core', async () => {
    const { handle } = setup();
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    // 帧里没带 upgrade 头也会补上（模块侧重建同 CF 语义），所以这里直测 DO 拒接路径：
    // 传一个 DO 明确拒接的形状——headers 带 upgrade 值非 websocket。
    socket.emit('message', {
      data: JSON.stringify({
        v: 1,
        type: 'upgrade-request',
        requestId: 'up-9',
        path: '/api/inbox/ws',
        query: '',
        headers: { upgrade: 'h2c' },
      }),
    });
    await settle();
    const response = frameOf(socket.sent, 'response');
    expect(response).toMatchObject({ v: 1, type: 'response', requestId: 'up-9', status: 426 });
    expect(Buffer.from(String(response!.body), 'base64').toString('utf8')).toBe('Expected websocket');
    handle.stop();
  });

  it('ws-close 帧 → DO 收 webSocketClose（code/reason/wasClean）', async () => {
    const { handle } = setup();
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    socket.emit('message', {
      data: JSON.stringify({ v: 1, type: 'upgrade-request', requestId: 'up-1', path: '/api/inbox/ws', query: '', headers: {} }),
    });
    await settle();
    socket.emit('message', {
      data: JSON.stringify({ v: 1, type: 'ws-close', requestId: 'up-1', code: 1000, reason: 'bye' }),
    });
    await settle();
    expect(InboxDo.instances[0]!.closed).toEqual([{ code: 1000, reason: 'bye', wasClean: true }]);
    handle.stop();
  });

  it('隧道断开：全部虚拟通道收摊（DO 收 webSocketClose，模块侧重连后可再协商）', async () => {
    const { handle } = setup();
    await settle();
    const socket = FakeSocket.instances[0]!;
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    socket.emit('message', {
      data: JSON.stringify({ v: 1, type: 'upgrade-request', requestId: 'up-1', path: '/api/inbox/ws', query: '', headers: {} }),
    });
    await settle();
    expect(InboxDo.instances[0]!.closed).toHaveLength(0);

    socket.emit('close');
    await settle();
    expect(InboxDo.instances[0]!.closed).toEqual([
      { code: 1001, reason: 'tunnel closed', wasClean: false },
    ]);
    handle.stop();
  });
});
