// SPDX-License-Identifier: AGPL-3.0-only
/**
 * connect 反连隧道 DO（issue #349，决策 #109）：
 * 模块 dial-home 反连后，core 到模块的反向代理出口住这里。
 *
 * 运行体定位（决策 #106/#109）：DO 是 CF 落点的**过渡事实**而非承诺——Node 运行体
 * 纯 WS（无 DO）；本类只依赖 `state.acceptWebSocket`（hibernation API，省费的关键：
 * 模块长连不占 CPU 时间，只有帧到达才唤醒计费）与 websocket handlers，平台专属面
 * 收敛在这一层，平替时按同名内部路由重写本类即可。
 *
 * 对外面 = stub.fetch 内部路由（DO RPC 不用，类型面与运行体都依赖最小 workers 面）：
 * - GET  https://tunnel.internal/connect?moduleId=&keyHash=  WS upgrade 交接（101 + client）
 * - POST https://tunnel.internal/forward?target=<路径+查询>   数据面转发（回模块 HTTP 响应）
 * - POST https://tunnel.internal/poll?moduleId=&keyHash=&waitMs=  HTTP 兜底长轮询
 * - POST https://tunnel.internal/respond?moduleId=&keyHash=   模块对轮询帧的 HTTP 回答
 * - GET  https://tunnel.internal/status?moduleId=             在线状态（「测试连接」）
 *
 * 参考（只参考模式，不动其代码）：app/modules/chat/worker/src/do/ChannelRoom.js 的
 * DO websocket 模式（acceptWebSocket + serializeAttachment）；#51 验签纪律照搬：
 * 入站先验（upgrade/poll/respond 由路由层核哈希后带参进来，DO 侧再验启停状态）+
 * 已建连按帧重验（每条响应帧回库重查**凭据是否被吊销**；哈希不重查——建连已核、换 key = 重连；
 * enabled 不参与隧道核验，见 connect-registry.ts：pending 模块必须能拨上来做「测试连接」）。
 *
 * 连接池语义（决策 #109：连接形式模块自选，core 备能力不强制）：一房多连 = 广播取
 * 最先响应者（connect 模块默认单实例部署，多连是重连竞态窗口的过渡形态）；
 * 负载均衡/粘滞归后续 issue。
 */
import { verifyConnectCredential } from '../services/connect-registry';

/** serializeAttachment 形状（决策 #51 同纪律：只存已核验的绑定事实，JSON 可序列化）。 */
export interface TunnelAttachment {
  moduleId: string;
  /** 建连时已核验的 keyHash（64 位小写 hex）；断线清表后重连必经 upgrade 重核（测试锁定）。 */
  keyHash: string;
}

/** 隧道请求帧（壳侧 → 模块）。响应按 requestId 配对回帧。 */
export interface TunnelRequestFrame {
  v: 1;
  type: 'request';
  requestId: string;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string | null;
}

/** 隧道响应帧（模块 → 壳）。 */
export interface TunnelResponseFrame {
  v: 1;
  type: 'response';
  requestId: string;
  status: number;
  headers: Record<string, string>;
  body: string | null;
}

/** 隧道升级请求帧（壳 → 模块，#433 WS 直通）：无体，101 后数据走 ws-message 帧。 */
export interface TunnelUpgradeRequestFrame {
  v: 1;
  type: 'upgrade-request';
  requestId: string;
  path: string;
  query: string;
  headers: Record<string, string>;
}

/** 隧道升级结果帧（模块 → 壳）：status 101 = 握手成立；非 101 = 模块拒接。 */
export interface TunnelUpgradeResponseFrame {
  v: 1;
  type: 'upgrade-response';
  requestId: string;
  status: number;
  headers: Record<string, string>;
}

/** WS 双向数据帧（#433）：body 一律 base64；binary=false 时为 utf8 文本。 */
export interface TunnelWsMessageFrame {
  v: 1;
  type: 'ws-message';
  requestId: string;
  body: string;
  binary: boolean;
}

/** 通道关闭帧（#433）：任一侧断开时通知对端跟随收摊。 */
export interface TunnelWsCloseFrame {
  v: 1;
  type: 'ws-close';
  requestId: string;
  code?: number;
  reason?: string;
}

export type TunnelFrame =
  | TunnelRequestFrame
  | TunnelResponseFrame
  | TunnelUpgradeRequestFrame
  | TunnelUpgradeResponseFrame
  | TunnelWsMessageFrame
  | TunnelWsCloseFrame;

/** DO 环境绑定（只读；核验走 CORE_DB 定向读，隧道面不写库）。 */
export interface TunnelEnv {
  CORE_DB: D1Database;
}

/** 帧协议版本（请求/响应帧的 v 字段必须 = 1）。 */
export const TUNNEL_PROTOCOL_VERSION = 1 as const;

/** DO 内部路由 host（仅 stub.fetch 可达，外部请求打不进来）。 */
export const TUNNEL_INTERNAL_ORIGIN = 'https://tunnel.internal';

/**
 * 同域隧道的请求头隔离（#349 定案）：壳与模块同域，用户浏览器带来的登录态绝不下发到
 * 模块进程。入口（entry.prod）先剔一次，DO 转发前再剔一次（纵深：内部调用也不漏）。
 *
 * `authorization` 不在剔除名单（#349 真机取证修正）：壳的会话只认 Cookie
 * （session.ts readSessionFromCookie），Authorization 不是壳的凭证；而模块页面带的
 * `Bearer <模块 token>` 就是 core 签给它自己 aud 的 JWT，剔掉等于让模块永远拿不到凭证
 * （模块侧 `missing bearer token` 401 即此因）。**不变量**：若壳将来引入 Bearer 会话，
 * 必须改成由壳重签模块 token 再下发，不得把用户凭证透传给模块。
 */
export const TUNNEL_STRIPPED_REQUEST_HEADERS = new Set([
  'cookie',
  'cookie2',
  'proxy-authorization',
  'x-setup-token',
]);

/**
 * 同域隧道的响应头隔离（#349 定案）：模块不能让壳域下 cookie、改 CORS、注入 CSP/XFO，
 * 也不能声明 content-encoding（body 已被隧道解码/重编码）。保留 content-type、
 * cache-control、etag、last-modified、location、content-disposition 等语义头。
 */
export const TUNNEL_STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'content-encoding',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'strict-transport-security',
]);

/** 每请求转发超时（毫秒）：模块侧无响应即 504（HTTP 轮询回答可能耗时，给足上限）。 */
const FORWARD_TIMEOUT_MS = 15_000;
/** 长轮询服务端等待上限（毫秒；模块 waitMs 再大也截断，防 DO 挂请求超平台上限）。 */
const MAX_POLL_WAIT_MS = 25_000;
/** 单条隧道帧 body 上限（base64 后约 1.5MB，低于 Workers 帧上限，防单帧打爆内存）。 */
const MAX_FRAME_BODY_BYTES = 1_500_000;
/** 一房最大并发转发（连接池语义未定的过渡上限，防单房打爆）。 */
const MAX_PENDING = 32;
/** 一房最大并发升级通道（#433）：通道不占 pending（常驻），单独设限防打爆。 */
const MAX_CHANNELS = 256;
/** 单次 poll 摘取的帧数上限（模块侧按批处理，多帧再来一轮）。 */
const MAX_POLL_BATCH = 16;
/**
 * 半开连接探测的扫描间隔（毫秒，#458）：对端 NAT 静默丢连接后 TCP 层不报错，DO 只当它活着，
 * 于是离线转发一直落到超时/503「模块不在线」而不是快速判死。周期扫描按 lastSeen 主动收尸。
 */
const IDLE_SCAN_INTERVAL_MS = 60_000;
/**
 * 判半开的空闲阈值（毫秒，#458）：模块每 30s 发一次 ping 帧（另有业务帧/数据帧同样刷新），
 * 留出三倍余量吸收网络抖动与 DO 唤醒延迟，超过即视为连接已死。
 */
const IDLE_TIMEOUT_MS = 90_000;

/** 升级通道的 attachment 形状（#433）：serializeAttachment 可序列化；tunnelChannel 标记
 * 把它与 dial-in 连接的 attachment 区分开（构造函数重挂时判这个标记）。 */
export interface TunnelChannelAttachment {
  tunnelChannel: true;
  requestId: string;
  moduleId: string;
  keyHash: string;
}

/** 升级通道在内存表的登记项：server 槽（浏览器侧 pair 槽）→ 绑定的模块连接。 */
interface TunnelChannel {
  requestId: string;
  moduleId: string;
  keyHash: string;
  /** 模块 dial-home 连接（升级帧发到哪条、后续数据帧就归哪条）。 */
  socket: WebSocket;
}

/** 附着在挂起转发上的状态：resolve + 超时计时器 + 轮询投递标记。 */
interface PendingEntry {
  frame: TunnelRequestFrame | TunnelUpgradeRequestFrame;
  resolve: (frame: TunnelResponseFrame | TunnelUpgradeResponseFrame, socket?: WebSocket) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  /** false = 还在等投递（WS/poll）；true = 已交到模块手里，只等 response/respond。 */
  delivered: boolean;
  /** 这帧实际发出去的 socket。空集合 = 走 poll 队列，不归任何一条连接。 */
  sockets: Set<WebSocket>;
}

export class TunnelRoom {
  private state: DurableObjectState;
  private env: TunnelEnv;
  /** 存活连接（hibernation 唤醒后由构造函数从 attachments 重建）。 */
  private connections: Map<WebSocket, TunnelAttachment>;
  /** requestId → 挂起的转发（forward 进、response 帧/respond 出）。一帧只一条，广播不覆盖。 */
  private pending: Map<string, PendingEntry>;
  /** 已结束的 requestId（已回答/已超时/已拒）。同一帧的后到响应直接丢，不当伪造帧把连接关掉。 */
  private settled: Set<string>;
  /** 长轮询等待者（有帧可摘时唤醒）。 */
  private pollWaiters: Array<{ resolve: () => void; timer: ReturnType<typeof setTimeout> }>;
  /** 升级通道（#433）：浏览器侧 server 槽 → 通道事实（含绑定的模块连接）。 */
  private channels: Map<WebSocket, TunnelChannel>;
  /** requestId → 浏览器侧 server 槽（模块方向的 ws-message/ws-close 帧反查用）。 */
  private channelsByRequestId: Map<string, WebSocket>;
  /** 每条 dial-in 连接最后一次收到帧的时刻（#458 半开探测用；不放进 attachment，纯运行时事实）。 */
  private lastSeen: Map<WebSocket, number>;
  /** 半开扫描定时器（#458）：房间空即清掉，不做常驻 interval 把 DO 钉活。 */
  private idleTimer: ReturnType<typeof setInterval> | null;

  constructor(state: DurableObjectState, env: TunnelEnv) {
    this.state = state;
    this.env = env;
    this.connections = new Map();
    this.pending = new Map();
    this.settled = new Set();
    this.pollWaiters = [];
    this.channels = new Map();
    this.channelsByRequestId = new Map();
    this.lastSeen = new Map();
    this.idleTimer = null;

    // hibernation 唤醒：accept 过的 socket 重新挂回内存表（attachment 是建连时的核验事实）。
    // 升级通道槽的 attachment 带 tunnelChannel 标记，不进 connections（通道表按需惰性重挂，
    // 见 channelFor：模块连接可能已重连成新 socket，不能拿旧引用）。
    for (const socket of this.state.getWebSockets()) {
      const meta = socket.deserializeAttachment() as TunnelAttachment | TunnelChannelAttachment | null;
      if (meta && !('tunnelChannel' in meta) && meta.moduleId && meta.keyHash) {
        this.connections.set(socket, meta);
        // 唤醒时不知道睡了多久：按「刚见过」起算，死连接由后续扫描兜（不误杀重挂上来的活连接）。
        this.lastSeen.set(socket, Date.now());
      }
    }
    this.ensureIdleWatch();
  }

  /** 内部路由分发（routes/connect.ts 与数据面 entry.prod.ts 都走这里）。 */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    switch (url.pathname) {
      case '/connect':
        return this.handleConnect(request, url);
      case '/forward':
        return this.handleForward(request, url);
      case '/poll':
        return this.handlePoll(request, url);
      case '/respond':
        return this.handleRespond(request, url);
      case '/status':
        return this.handleStatus(url);
      default:
        return Response.json({ error: 'unknown tunnel route' }, { status: 404 });
    }
  }

  /** WS upgrade 交接：建连核验已由路由层做过（参数只带结果），这里 accept + 绑事实。 */
  private handleConnect(request: Request, url: URL): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'expected websocket upgrade' }, { status: 400 });
    }
    const moduleId = url.searchParams.get('moduleId') ?? '';
    const keyHash = url.searchParams.get('keyHash') ?? '';
    if (!moduleId || !keyHash) {
      return Response.json({ error: 'missing moduleId/keyHash' }, { status: 400 });
    }
    // WebSocketPair 双槽（workers-types 形状是 {0,1} 对象非元组，ChannelRoom 同款 Object.values 取槽）：
    // [0]=client 回给 upgrade，[1]=server 进 DO。
    const pair = new WebSocketPair() as unknown as { 0: WebSocket; 1: WebSocket };
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ moduleId, keyHash } satisfies TunnelAttachment);
    this.connections.set(server, { moduleId, keyHash });
    this.lastSeen.set(server, Date.now());
    this.ensureIdleWatch();
    server.send(
      JSON.stringify({ v: TUNNEL_PROTOCOL_VERSION, type: 'ready', moduleId }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * 数据面转发（壳 /m/<id>/* 入口进）：组请求帧 → WS 在线走 WS，否则进 poll 队列 →
   * 等模块 response 帧 / respond 回答 → 回 HTTP 响应。断线/无连接 503 人话；超时 504。
   */
  private async handleForward(request: Request, url: URL): Promise<Response> {
    const target = url.searchParams.get('target') ?? '';
    const targetUrl = new URL(target, TUNNEL_INTERNAL_ORIGIN);

    // WS 直通（#433）：upgrade 请求走升级帧协商，不进 HTTP 帧队列（poll 队列不承载 upgrade）。
    if (url.searchParams.get('ws') === '1') {
      return this.handleForwardUpgrade(request, url, targetUrl);
    }

    // 每次转发前重验已建连凭据（#349 定案）：吊销立刻生效，不等模块自己回 response。
    // 失败连接先关 1008 并移出本次投递名单，用户请求（含任何剩余头）不发给它。
    const live = await this.revalidatedConnections();
    // 离线即 503 人话（任务书定案「路由 503 人话」）：无 WS 连接且无 poll 等待者 = 模块
    // 必不在收帧（poll 兜底的模块在等待期内会挂着 waiter），队列投递无从谈起，不等超时。
    if (live.length === 0 && this.pollWaiters.length === 0) {
      return tunnelDown(
        targetUrl,
        503,
        'connect 模块当前不在线：隧道未建立（模块未 dial-home 或已断开）',
      );
    }
    if (this.pending.size >= MAX_PENDING) {
      return tunnelDown(targetUrl, 503, '隧道并发已达上限，请稍后重试');
    }

    let body: string | null = null;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const raw = await request.arrayBuffer();
      if (raw.byteLength > MAX_FRAME_BODY_BYTES) {
        return tunnelDown(targetUrl, 413, '请求体超出隧道帧上限');
      }
      body = raw.byteLength > 0 ? arrayBufferToBase64(raw) : null;
    }

    const headers = this.forwardHeaders(request);

    const frame: TunnelRequestFrame = {
      v: TUNNEL_PROTOCOL_VERSION,
      type: 'request',
      requestId: newTunnelRequestId(),
      method: request.method,
      path: targetUrl.pathname,
      query: targetUrl.search.replace(/^\?/, ''),
      headers,
      body,
    };

    const responseFrame = await this.dispatch(frame, live);
    if (!responseFrame) {
      return live.length === 0
        ? tunnelDown(targetUrl, 503, 'connect 模块未在时限内应答（poll 兜底窗口内无模块来取）')
        : tunnelDown(targetUrl, 504, 'connect 模块未在时限内响应（隧道可能已断开）');
    }
    if (responseFrame.type !== 'response') {
      // 模块只会对 request 帧回 response；防御未知帧型（升级帧不会配到 HTTP 转发上）。
      return tunnelDown(targetUrl, 502, 'connect 模块回了不支持的隧道帧');
    }
    return this.responseFromFrame(responseFrame);
  }

  /** 转发头收集（handleForward 与升级分支共用）：逐跳头与同域隔离头都不进帧。 */
  private forwardHeaders(request: Request): Record<string, string> {
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      // 壳内代理面逐跳头不透传（RFC 7230；host/content-length 由模块侧按帧重建）。
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower) || TUNNEL_STRIPPED_REQUEST_HEADERS.has(lower)) return;
      headers[key] = value;
    });
    return headers;
  }

  /**
   * WS 直通升级分支（#433）：升级帧广播给活连接取最先应答的模块，101 后建 pair 把
   * server 槽登记成通道（node 形态由 tunnel-runtime handleUpgrade 接上真 socket，
   * CF 形态由平台绑）。浏览器侧数据经通道转 ws-message 帧，模块侧回帧送回 server 槽。
   * 无 WS 连接（poll-only）即 503：poll 队列不承载 upgrade，不存在「降级轮询」。
   */
  private async handleForwardUpgrade(request: Request, url: URL, targetUrl: URL): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'expected websocket upgrade' }, { status: 400 });
    }
    const live = await this.revalidatedConnections();
    if (live.length === 0) {
      return tunnelDown(
        targetUrl,
        503,
        'connect 模块实时通道不可用：WS 隧道未建立（poll-only 模块不支持 WebSocket 直通）',
      );
    }
    if (this.channels.size >= MAX_CHANNELS) {
      return tunnelDown(targetUrl, 503, '隧道实时通道已达上限，请稍后重试');
    }

    const frame: TunnelUpgradeRequestFrame = {
      v: TUNNEL_PROTOCOL_VERSION,
      type: 'upgrade-request',
      requestId: newTunnelRequestId(),
      path: targetUrl.pathname,
      query: targetUrl.search.replace(/^\?/, ''),
      headers: this.forwardHeaders(request),
    };

    const answer = await this.dispatchUpgrade(frame, live);
    if (!answer) {
      return tunnelDown(targetUrl, 504, 'connect 模块未在时限内完成 WebSocket 升级（隧道可能已断开）');
    }
    if (answer.frame.type === 'response') {
      // 模块明确拒接（DO 返回非 101，如 401/426）：按 HTTP 语义回给浏览器。
      return this.responseFromFrame(answer.frame);
    }
    if (answer.frame.status !== 101) {
      return tunnelDown(targetUrl, 502, 'connect 模块拒绝 WebSocket 升级');
    }

    // 101：pair 同 handleConnect（[0]=client 回给壳外层 upgrade，[1]=server 登记通道）。
    // node 形态：NodeWebSocketPair 从 upgrade 上下文取槽，tunnel-runtime 拿 pending.socket
    // 接上真浏览器连接——与 dial-in 同一条接线；CF 形态：平台原生 pair + 绑定。
    const pair = new WebSocketPair() as unknown as { 0: WebSocket; 1: WebSocket };
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    const channel: TunnelChannel = {
      requestId: frame.requestId,
      moduleId: answer.meta.moduleId,
      keyHash: answer.meta.keyHash,
      socket: answer.socket,
    };
    server.serializeAttachment({
      tunnelChannel: true,
      requestId: channel.requestId,
      moduleId: channel.moduleId,
      keyHash: channel.keyHash,
    } satisfies TunnelChannelAttachment);
    this.channels.set(server, channel);
    this.channelsByRequestId.set(channel.requestId, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * 升级帧广播：同 deliverToSockets 的广播取首答语义，但把应答的 socket 一并交回
   * （通道数据帧必须归到应答那条连接，不能广播给别的重连竞态连接）。
   */
  private dispatchUpgrade(
    frame: TunnelUpgradeRequestFrame,
    live: Array<[WebSocket, TunnelAttachment]>,
  ): Promise<{ frame: TunnelUpgradeResponseFrame | TunnelResponseFrame; socket: WebSocket; meta: TunnelAttachment } | null> {
    const timeoutToken = Symbol('upgrade-timeout');
    return new Promise<{
      frame: TunnelUpgradeResponseFrame | TunnelResponseFrame;
      socket: WebSocket;
      meta: TunnelAttachment;
    }>((resolve, reject) => {
      const sockets = new Set<WebSocket>();
      const timer = setTimeout(() => {
        this.clearPending(frame.requestId);
        reject(timeoutToken);
      }, FORWARD_TIMEOUT_MS);
      this.pending.set(frame.requestId, {
        frame,
        resolve: (answerFrame, answerSocket) => {
          // 应答的连接就是通道归属；不在 live 名单（重连竞态窗口）时按第一条活连接兜底。
          const bound = live.find(([socket]) => socket === answerSocket);
          if (bound) {
            resolve({ frame: answerFrame, socket: bound[0], meta: bound[1] });
            return;
          }
          const fallback = live[0];
          if (!fallback) {
            reject(new Error('no live connection'));
            return;
          }
          resolve({ frame: answerFrame, socket: fallback[0], meta: fallback[1] });
        },
        reject,
        timer,
        delivered: true,
        sockets,
      });
      for (const [socket, meta] of live) {
        if (!this.connections.has(socket)) continue;
        try {
          socket.send(JSON.stringify({ ...frame, moduleId: meta.moduleId }));
          sockets.add(socket);
        } catch {
          // 单条发不出去就跳过，还有别的连接可以答。
        }
      }
      if (sockets.size === 0) {
        this.clearPending(frame.requestId);
        reject(new Error('send failed'));
      }
    }).catch(() => null);
  }

  /**
   * 转发前重验每条活连接的凭据（#51 按帧重验的入口侧版本）。同一 moduleId+keyHash 只查一次；
   * 吊销的连接关 1008 并清其在途帧，返回本次可投递的连接。
   */
  private async revalidatedConnections(): Promise<Array<[WebSocket, TunnelAttachment]>> {
    const live: Array<[WebSocket, TunnelAttachment]> = [];
    const checked = new Map<string, boolean>();
    for (const [socket, meta] of this.connections) {
      const credentialKey = `${meta.moduleId}\u0000${meta.keyHash}`;
      let ok = checked.get(credentialKey);
      if (ok === undefined) {
        const gate = await verifyConnectCredential(this.env.CORE_DB, meta.moduleId, meta.keyHash);
        ok = gate.ok;
        checked.set(credentialKey, ok);
      }
      if (!ok) {
        this.rejectInFlight(socket, new Error('credential revoked'));
        this.closeSocket(socket, 1008, 'credential revoked');
        continue;
      }
      live.push([socket, meta]);
    }
    return live;
  }

  /**
   * 投递单帧并等回答：WS 连接广播取最先响应；无 WS 连接进 poll 队列等模块轮询+回答。
   * 超时 reject(null)。返回 resolve 的首条响应帧；全失败回 null。
   */
  private dispatch(
    frame: TunnelRequestFrame,
    live: Array<[WebSocket, TunnelAttachment]>,
  ): Promise<TunnelResponseFrame | TunnelUpgradeResponseFrame | null> {
    const timeoutToken = Symbol('forward-timeout');
    const attempt =
      live.length > 0
        ? this.deliverToSockets(live, frame, timeoutToken)
        : this.deliverOverQueue(frame, timeoutToken);
    return attempt.catch(() => null);
  }

  /**
   * WS 广播：一帧只挂一条 pending，发给当前每条活连接。
   * 先回答的生效；其余连接后到的同一帧响应丢弃，不关连接。
   * 只有收到这帧的连接全断了，才判这一帧失败。
   */
  private deliverToSockets(
    live: Array<[WebSocket, TunnelAttachment]>,
    frame: TunnelRequestFrame,
    timeoutToken: symbol,
  ): Promise<TunnelResponseFrame | TunnelUpgradeResponseFrame> {
    return new Promise<TunnelResponseFrame | TunnelUpgradeResponseFrame>((resolve, reject) => {
      const sockets = new Set<WebSocket>();
      const timer = setTimeout(() => {
        this.clearPending(frame.requestId);
        reject(timeoutToken);
      }, FORWARD_TIMEOUT_MS);
      this.pending.set(frame.requestId, { frame, resolve, reject, timer, delivered: true, sockets });
      for (const [socket, meta] of live) {
        if (!this.connections.has(socket)) continue;
        try {
          socket.send(JSON.stringify({ ...frame, moduleId: meta.moduleId }));
          sockets.add(socket);
        } catch {
          // 单条发不出去就跳过，还有别的连接可以答。
        }
      }
      if (sockets.size === 0) {
        this.clearPending(frame.requestId);
        reject(new Error('send failed'));
      }
    });
  }

  /** 队列投递（模块走 HTTP 兜底）：帧进队列等 poll 摘取，respond 回答后 resolve。 */
  private deliverOverQueue(
    frame: TunnelRequestFrame,
    timeoutToken: symbol,
  ): Promise<TunnelResponseFrame | TunnelUpgradeResponseFrame> {
    return new Promise<TunnelResponseFrame | TunnelUpgradeResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(frame.requestId);
        reject(timeoutToken);
      }, FORWARD_TIMEOUT_MS);
      // delivered=false = 未投递（poll 可摘）；摘走才置 true。
      this.pending.set(frame.requestId, {
        frame,
        resolve,
        reject,
        timer,
        delivered: false,
        sockets: new Set(),
      });
      this.wakePollWaiters();
    });
  }

  /** HTTP 兜底长轮询：摘 delivered=false 的帧；空且带 waitMs 时挂等待（上限截断）。 */
  private async handlePoll(request: Request, url: URL): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json({ error: 'POST only' }, { status: 405 });
    }
    const moduleId = url.searchParams.get('moduleId') ?? '';
    const keyHash = url.searchParams.get('keyHash') ?? '';
    // 轮询与 WS upgrade 同一核验纪律（#51：每次入站都核，不认会话）。
    const gate = await verifyConnectCredential(this.env.CORE_DB, moduleId, keyHash);
    if (!gate.ok) {
      return Response.json({ error: gate.error }, { status: gate.status });
    }
    const waitMs = Math.min(
      Math.max(0, Number(url.searchParams.get('waitMs') ?? 0) || 0),
      MAX_POLL_WAIT_MS,
    );
    const batch = this.takeQueuedFrames(moduleId);
    if (batch.length > 0 || waitMs <= 0) {
      return Response.json({ requests: batch });
    }
    await this.waitPollable(waitMs);
    return Response.json({ requests: this.takeQueuedFrames(moduleId) });
  }

  /** 模块对轮询帧的 HTTP 回答（形状同 WS response 帧，纪律同：核验 + pending 配对）。 */
  private async handleRespond(request: Request, url: URL): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json({ error: 'POST only' }, { status: 405 });
    }
    const moduleId = url.searchParams.get('moduleId') ?? '';
    const keyHash = url.searchParams.get('keyHash') ?? '';
    const gate = await verifyConnectCredential(this.env.CORE_DB, moduleId, keyHash);
    if (!gate.ok) {
      return Response.json({ error: gate.error }, { status: gate.status });
    }
    const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
    const rawStatus = payload?.status;
    const statusOk =
      typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599;
    if (!requestId || !statusOk) {
      return Response.json({ error: 'malformed respond payload' }, { status: 400 });
    }
    const entry = this.pending.get(requestId);
    if (!entry) {
      return Response.json({ error: 'unknown or expired requestId' }, { status: 404 });
    }
    // #51 按帧重验已由上方 gate 承担（respond 每次都核）。
    this.clearPending(requestId);
    entry.resolve({
      v: TUNNEL_PROTOCOL_VERSION,
      type: 'response',
      requestId,
      status: rawStatus as number,
      headers: isHeaderMap(payload?.headers),
      body: typeof payload?.body === 'string' ? payload.body : null,
    });
    return Response.json({ ok: true });
  }

  /** 在线状态（「测试连接」消费）：在线 = 存活 WS 会话 > 0（在线 ≠ enabled，见 connect-registry）。 */
  private handleStatus(url: URL): Response {
    const moduleId = url.searchParams.get('moduleId') ?? '';
    return Response.json({ moduleId, online: this.connections.size > 0 });
  }

  /** 摘取队列帧（FIFO；只摘未投递的，摘走置 delivered）。帧内补 moduleId（模块侧自校验；
   * 队列按房=DO 一房一模块天然隔离，双保险）。 */
  private takeQueuedFrames(moduleId: string): Array<TunnelRequestFrame & { moduleId: string }> {
    const out: Array<TunnelRequestFrame & { moduleId: string }> = [];
    for (const entry of this.pending.values()) {
      if (entry.delivered) continue;
      // 升级帧不进队列（handleForwardUpgrade 无 WS 连接直接 503，不投递）。
      if (entry.frame.type !== 'request') continue;
      entry.delivered = true;
      // 帧内带 moduleId（模块侧自校验），队列按房（DO 一房一模块）天然隔离，双保险。
      out.push({ ...entry.frame, moduleId });
      if (out.length >= MAX_POLL_BATCH) break;
    }
    return out;
  }

  /** 挂等待：有帧进队（wakePollWaiters）或 waitMs 到时返回。 */
  private waitPollable(waitMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.pollWaiters = this.pollWaiters.filter((w) => w.resolve !== notify);
        this.stopIdleWatchIfIdle();
        resolve();
      }, waitMs);
      const notify = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pollWaiters.push({ resolve: notify, timer });
    });
  }

  private wakePollWaiters(): void {
    for (const waiter of this.pollWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    // #458：等待者清空后才算真正空闲（无连接无等待 = 可以睡眠）。
    this.stopIdleWatchIfIdle();
  }

  /** 模块 → 壳方向：响应帧配对 resolve；请求帧本期不用（壳→模块单程数据面）。 */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer | Uint8Array): Promise<void> {
    // #458：任何入站帧都证明这条连接还活着（ping/pong/request/response/通道数据帧一视同仁）。
    this.touchConnection(ws);
    // 升级通道槽（#433）：message 是浏览器原始 WS 数据，不是隧道协议帧，直接转帧下行。
    const channel = this.channelFor(ws);
    if (channel) {
      await this.relayToModule(ws, channel, message);
      return;
    }
    const meta = this.connections.get(ws);
    if (!meta) {
      // 无绑定的 socket（构造函数重挂失败/外来 socket）：立即按策略违规关（1008）。
      this.closeSocket(ws, 1008, 'no bound attachment');
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(asText(message)) as Record<string, unknown>;
    } catch {
      this.closeSocket(ws, 1008, 'malformed frame');
      return;
    }

    if (frame.type === 'ping') {
      // 应用层 ping（auto-response 不可用的运行时兜底）：同样按帧重验，吊销即关 1008，不回 pong。
      const gate = await verifyConnectCredential(this.env.CORE_DB, meta.moduleId, meta.keyHash);
      if (!gate.ok) {
        this.closeSocket(ws, 1008, 'credential revoked');
        return;
      }
      ws.send(JSON.stringify({ v: TUNNEL_PROTOCOL_VERSION, type: 'pong' }));
      return;
    }
    if (frame.type === 'pong') return;

    if (frame.type === 'ws-message') {
      // 模块 → 浏览器方向的通道数据帧（#433）：按 requestId 反查 server 槽送回。
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      const body = typeof frame.body === 'string' ? frame.body : '';
      if (!requestId || body.length > MAX_FRAME_BODY_BYTES) {
        // 未知 requestId 走通道反查为准；超限/缺 id 按坏帧关（防伪造帧打爆内存）。
        this.closeSocket(ws, 1008, 'malformed ws-message frame');
        return;
      }
      const server = this.channelsByRequestId.get(requestId);
      if (!server) return; // 通道已收摊：迟到帧丢弃（不关连接，模块可能只是慢半拍）。
      // #51 按帧重验：数据帧也按纪律重验凭据，吊销立即断通道。
      const gate = await verifyConnectCredential(this.env.CORE_DB, meta.moduleId, meta.keyHash);
      if (!gate.ok) {
        this.closeChannel(server, 1008, 'credential revoked');
        this.closeSocket(ws, 1008, 'credential revoked');
        return;
      }
      try {
        server.send(
          frame.binary === true
            ? base64ToArrayBuffer(body)
            : new TextDecoder().decode(base64ToArrayBuffer(body)),
        );
      } catch {
        // server 槽已死：通道收摊（webSocketClose 会再通知模块一次，幂等）。
        this.closeChannel(server, 1011, 'channel relay failed');
      }
      return;
    }

    if (frame.type === 'ws-close') {
      // 模块侧主动收摊通道（#433）：关浏览器侧 server 槽，通道表清理。
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      if (!requestId) {
        this.closeSocket(ws, 1008, 'malformed ws-close frame');
        return;
      }
      const server = this.channelsByRequestId.get(requestId);
      if (!server) return;
      const code = typeof frame.code === 'number' ? frame.code : 1000;
      const reason = typeof frame.reason === 'string' ? frame.reason : '';
      this.closeChannel(server, code, reason);
      return;
    }

    if (frame.type === 'response' || frame.type === 'upgrade-response') {
      // 响应帧形状校验：requestId 必须是字符串、status 必须是合法 HTTP 状态码段
      // （Response 构造器拒绝超段状态码，不校验会被伪造帧炸掉 DO）。
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      const rawStatus = frame.status;
      const statusOk =
        typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599;
      if (frame.type === 'upgrade-response') {
        // 升级结果帧的合法段是 101（成功）或模块 handler 异常的 500（见 sdk host）；
        // 其余状态不出现（拒接走普通 response 帧）。
        if (!requestId || rawStatus !== 101) {
          this.closeSocket(ws, 1008, 'malformed upgrade-response frame');
          return;
        }
      } else if (!requestId || !statusOk) {
        this.closeSocket(ws, 1008, 'malformed response frame');
        return;
      }
      if (this.settled.has(requestId)) {
        // 同一帧已经有别的连接答过（或已超时）。后到的丢掉，不把还活着的连接关掉。
        return;
      }
      const entry = this.pending.get(requestId);
      if (!entry || !entry.sockets.has(ws)) {
        // 无人等这个 requestId，或这条连接根本没收到过这帧：伪造帧，关。
        this.closeSocket(ws, 1008, 'unsolicited response');
        return;
      }
      // #51 按帧重验（轻量版）：吊销（哈希被清/换）随帧生效；哈希不重查（建连已核 + 换 key = 重连）；
      // enabled 不在此判（pending 模块要能拨上来；启停门禁在 token/导航面）。
      const gate = await verifyConnectCredential(this.env.CORE_DB, meta.moduleId, meta.keyHash);
      if (!gate.ok) {
        // 在途转发立刻 reject（调用面收 504/503），socket 关 1008（重连必重新核哈希）。
        this.clearPending(requestId);
        entry.reject(new Error('credential revoked'));
        this.closeSocket(ws, 1008, 'credential revoked');
        return;
      }
      this.clearPending(requestId);
      if (frame.type === 'upgrade-response') {
        entry.resolve(
          {
            v: TUNNEL_PROTOCOL_VERSION,
            type: 'upgrade-response',
            requestId,
            status: 101,
            headers: isHeaderMap(frame.headers),
          },
          ws,
        );
        return;
      }
      entry.resolve(
        {
          v: TUNNEL_PROTOCOL_VERSION,
          type: 'response',
          requestId,
          status: rawStatus as number,
          headers: isHeaderMap(frame.headers),
          body: typeof frame.body === 'string' ? frame.body : null,
        },
        ws,
      );
      return;
    }

    // 其余帧型（含伪造 request）：不认识就关，不给协议外形状留活口。
    this.closeSocket(ws, 1008, 'unsupported frame');
  }

  /**
   * 断线（模块侧 close / 异常）：清内存表与该连接投递中的 pending（reject → 转发面
   * 取其余连接或 504）。断线清 attachment：socket 已死，重连必经 upgrade 重新核哈希
   * （1018/1008 语义由 routes/connect.ts 拒绝码承载，测试锁定）。
   */
  webSocketClose(ws: WebSocket): void {
    // 浏览器侧通道槽断开（#433）：通知模块收摊，通道表清掉，不走 dial-in 逻辑。
    const channel = this.channels.get(ws);
    if (channel) {
      this.channels.delete(ws);
      this.channelsByRequestId.delete(channel.requestId);
      try {
        channel.socket.send(
          JSON.stringify({
            v: TUNNEL_PROTOCOL_VERSION,
            type: 'ws-close',
            requestId: channel.requestId,
            code: 1000,
            reason: 'browser closed',
          } satisfies TunnelWsCloseFrame),
        );
      } catch {
        // 模块连接已死：模块侧 close 钩子会自行收摊。
      }
      return;
    }
    this.dropConnection(ws);
    // 模块 dial-home 断了：绑这条连接的通道全部收摊（server 槽关 1011，浏览器侧自然断）。
    this.closeChannelsOnSocket(ws);
    this.rejectInFlight(ws, new Error('tunnel socket closed'));
  }

  /** 平台异常断开（error handler 必须有，否则 DO 抛未捕获）；语义同 close。 */
  webSocketError(ws: WebSocket): void {
    const channel = this.channels.get(ws);
    if (channel) {
      this.channels.delete(ws);
      this.channelsByRequestId.delete(channel.requestId);
      return;
    }
    this.dropConnection(ws);
    this.closeChannelsOnSocket(ws);
    this.rejectInFlight(ws, new Error('tunnel socket error'));
  }

  /**
   * 通道表反查（#433）：常驻路径；不在表时从 attachment 惰性重挂（hibernation 唤醒后
   * 模块连接可能已重连成新 socket，不能拿旧引用——按 moduleId 找一条活连接）。
   * 模块整体离线时返回 null（通道暂时哑，模块回来后重挂）。
   */
  private channelFor(ws: WebSocket): TunnelChannel | null {
    const existing = this.channels.get(ws);
    if (existing) return existing;
    const meta = ws.deserializeAttachment() as TunnelChannelAttachment | TunnelAttachment | null;
    if (!meta || !('tunnelChannel' in meta)) return null;
    let socket: WebSocket | null = null;
    for (const [candidate, connMeta] of this.connections) {
      if (connMeta.moduleId === meta.moduleId) {
        socket = candidate;
        break;
      }
    }
    if (!socket) return null;
    const channel: TunnelChannel = {
      requestId: meta.requestId,
      moduleId: meta.moduleId,
      keyHash: meta.keyHash,
      socket,
    };
    this.channels.set(ws, channel);
    this.channelsByRequestId.set(channel.requestId, ws);
    return channel;
  }

  /** 浏览器 → 模块方向的数据帧转发（#433）：按帧重验凭据，吊销立即断通道。 */
  private async relayToModule(
    ws: WebSocket,
    channel: TunnelChannel,
    message: string | ArrayBuffer | Uint8Array,
  ): Promise<void> {
    const gate = await verifyConnectCredential(this.env.CORE_DB, channel.moduleId, channel.keyHash);
    if (!gate.ok) {
      // 吊销收摊：先关通道（浏览器侧 1008 人话），再关模块连接（同 dial-in 纪律：
      // 重连必经 upgrade 重核哈希，closeSocket 会顺带收掉绑这条连接的其余通道）。
      this.closeChannel(ws, 1008, 'credential revoked');
      this.closeSocket(channel.socket, 1008, 'credential revoked');
      return;
    }
    const payload =
      typeof message === 'string'
        ? { body: arrayBufferToBase64(new TextEncoder().encode(message).buffer as ArrayBuffer), binary: false }
        : { body: arrayBufferToBase64(message instanceof Uint8Array ? (message.buffer as ArrayBuffer) : message), binary: true };
    if (payload.body.length > MAX_FRAME_BODY_BYTES) {
      this.closeChannel(ws, 1009, 'message too big');
      return;
    }
    try {
      channel.socket.send(
        JSON.stringify({
          v: TUNNEL_PROTOCOL_VERSION,
          type: 'ws-message',
          requestId: channel.requestId,
          ...payload,
        } satisfies TunnelWsMessageFrame),
      );
    } catch {
      // 模块连接已死：通道收摊（模块侧 close 钩子也会扫一遍，幂等）。
      this.closeChannel(ws, 1011, 'tunnel relay failed');
    }
  }

  /** 关单个通道：清表 + 关 server 槽（幂等；已死 socket 忽略）。 */
  private closeChannel(ws: WebSocket, code: number, reason: string): void {
    const channel = this.channels.get(ws);
    if (!channel) return;
    this.channels.delete(ws);
    this.channelsByRequestId.delete(channel.requestId);
    try {
      ws.close(code, reason);
    } catch {
      // 已死的 socket 关不上，忽略。
    }
  }

  /** 某条模块连接断开时收摊绑它的全部通道（#433）。 */
  private closeChannelsOnSocket(moduleSocket: WebSocket): void {
    for (const [server, channel] of [...this.channels]) {
      if (channel.socket !== moduleSocket) continue;
      this.channels.delete(server);
      this.channelsByRequestId.delete(channel.requestId);
      try {
        server.close(1011, 'module tunnel closed');
      } catch {
        // 同上。
      }
    }
  }

  /** 在线表读数（测试连接消费；在线 = 存活 WS 会话 > 0）。 */
  connectionsSize(): number {
    return this.connections.size;
  }

  /** 在途转发读数（测试消费：验证升级请求不落 poll 队列）。 */
  pendingSize(): number {
    return this.pending.size;
  }

  /**
   * 断线时只拿掉「只发给这条连接」的在途帧。
   * 还有别的连接握着同一帧时不拒，等那边回答。
   */
  private rejectInFlight(socket: WebSocket, reason: unknown): void {
    for (const [requestId, entry] of this.pending) {
      if (!entry.delivered || !entry.sockets.has(socket)) continue;
      entry.sockets.delete(socket);
      if (entry.sockets.size > 0) continue;
      this.clearPending(requestId);
      entry.reject(reason);
    }
  }

  private clearPending(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    this.rememberSettled(requestId);
  }

  /** 只留最近一批，防止长期运行把已结束的请求号堆满。 */
  private rememberSettled(requestId: string): void {
    this.settled.add(requestId);
    if (this.settled.size <= MAX_PENDING * 2) return;
    const oldest = this.settled.values().next().value;
    if (oldest !== undefined) this.settled.delete(oldest);
  }

  /**
   * 半开连接判定表更新（#458）：只记 dial-in 连接（通道槽不参与扫描）。
   * 挂在 webSocketMessage 入口，覆盖所有帧型，不必逐分支加。
   */
  private touchConnection(ws: WebSocket): void {
    if (!this.connections.has(ws)) return;
    this.lastSeen.set(ws, Date.now());
  }

  /** 移出在线表 + 清 lastSeen；房间真空了就把扫描定时器撤掉（DO 才能休眠）。 */
  private dropConnection(ws: WebSocket): void {
    this.connections.delete(ws);
    this.lastSeen.delete(ws);
    this.stopIdleWatchIfIdle();
  }

  /** 确保半开扫描在跑（有连接才起；已在跑不重复起）。 */
  private ensureIdleWatch(): void {
    if (this.idleTimer !== null) return;
    if (this.connections.size === 0) return;
    const timer = setInterval(() => this.sweepIdleConnections(), IDLE_SCAN_INTERVAL_MS);
    // Node 测试环境：不拿定时器钉住事件循环（Workers 的定时器是数字，没有 unref）。
    (timer as unknown as { unref?: () => void }).unref?.();
    this.idleTimer = timer;
  }

  /**
   * 房间空了就撤定时器（#458）：无连接且无 poll 等待者 = 没有任何事要做，
   * 留一个常驻 interval 会把 DO 一直钉在活跃态，违背 hibernation 省费前提。
   */
  private stopIdleWatchIfIdle(): void {
    if (this.idleTimer === null) return;
    if (this.connections.size > 0 || this.pollWaiters.length > 0) return;
    clearInterval(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * 半开扫描（#458）：超过 IDLE_TIMEOUT_MS 没收到任何帧的连接主动断（1000 idle timeout），
   * 按既有断线口径清场——在途帧 reject（转发面收 504 而非空等）、绑它的通道收摊、移出在线表。
   * 先 rejectInFlight 再 closeSocket：closeSocket 只清表关 socket，不管在途帧。
   */
  private sweepIdleConnections(): void {
    const now = Date.now();
    for (const socket of [...this.connections.keys()]) {
      const seen = this.lastSeen.get(socket) ?? now;
      if (now - seen <= IDLE_TIMEOUT_MS) continue;
      this.rejectInFlight(socket, new Error('tunnel idle timeout'));
      this.closeSocket(socket, 1000, 'idle timeout');
    }
    this.stopIdleWatchIfIdle();
  }

  /** 按策略违规关（1008 policy violation）：清内存表 + 关 socket（已死则忽略）。 */
  private closeSocket(socket: WebSocket, code: number, reason: string): void {
    this.dropConnection(socket);
    // 若这是模块 dial-home 连接，绑它的通道一并收摊（#433）；浏览器槽无通道表项则空转。
    this.closeChannelsOnSocket(socket);
    try {
      socket.close(code, reason);
    } catch {
      // 已死的 socket 关不上，忽略。
    }
  }

  /** 响应帧 → HTTP Response（隧道协议 v1：body 为 base64；content-type 等头透传）。 */
  private responseFromFrame(frame: TunnelResponseFrame): Response {
    const headers = new Headers();
    for (const [key, value] of Object.entries(frame.headers ?? {})) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower) || TUNNEL_STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
      headers.set(key, value);
    }
    const body = frame.body ? base64ToArrayBuffer(frame.body) : null;
    return new Response(body, { status: frame.status, headers });
  }
}

/** 隧道不可用/上游异常的统一 JSON 错误面（人话，§6.5 API JSON 口径）。 */
function tunnelDown(url: URL, status: 502 | 503 | 504 | 413, message: string): Response {
  return Response.json(
    { error: 'tunnel_unavailable', status, message, path: url.pathname },
    { status },
  );
}

function asText(message: string | ArrayBuffer | Uint8Array): string {
  if (typeof message === 'string') return message;
  return new TextDecoder().decode(message);
}

/** 伪造帧防入：headers 必须是 string→string 映射，非字符串值丢弃（不炸 Response 构造）。 */
function isHeaderMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(value as Record<string, unknown>)) {
    if (typeof headerValue === 'string') out[key] = headerValue;
  }
  return out;
}

/** 生成隧道请求 id（forward 入口调用；同一转发全程携带）。 */
function newTunnelRequestId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/** RFC 7230 逐跳头（代理面不透传；WebSocket upgrade 头同属连接级，不进帧）。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);
