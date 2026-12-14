// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 模块宿主运行时（决策 #110）：反连模块的「通用机器」单点——node HTTP 宿主 + dial-home
 * 反连客户端 + env 契约。模块作者只写业务（Hono app），三行接入：
 *
 *   import { startDialHome } from '@unself/sdk/host'
 *   startDialHome({ handler: app.fetch })
 *
 * env 契约（#108 两项，缺一不拨号；ADDR 可选）：
 * - UNSELF_CORE_URL    core 可达地址（域名 / 局域网 IP / Tailscale IP 均可，模块能连到即可）
 * - UNSELF_MODULE_KEY  浏览器生成的模块凭据明文（只在模块 env；core 只存哈希）
 * - UNSELF_MODULE_ADDR 可选，本地 HTTP 监听地址（默认 127.0.0.1:8790）
 *
 * 平台下发（#382 / #422，随 connect-manifest 响应写进 moduleEnv，与 CF 装配态 vars 同名同义）：
 * - MODULE_ID      实例 id（锁 aud / 分存储子域）
 * - CORE_JWKS_JSON  验签公钥 JWKS（DO 与 handler 共享同一份 env：模块 DO 内的验签面
 *                  （如 chat 的 core-auth）也读它，不写进 moduleEnv 就会在 DO 侧 503）
 * - MODULE_DB_DSN  专属库连接串：非空 = 自托管 PG 专属 schema（`@unself/sdk/host/pg` 的
 *                  `createPostgresD1`），缺失 = sqlite 落点（`@unself/sdk/host/sqlite` 的
 *                  `createSqliteD1` / 自带库）。二选一靠 `handle.provisioned()` 等一次（见
 *                  DialHomeHandle）。数据库适配器**不在本入口**：本文件只留反连宿主与 DO 替身，
 *                  不用库的模块不会因本入口把 `pg` 拖进产物。
 *
 * 契约纪律：本模块**只认进程 env，不读任何 .env 文件**——文件加载是调用方（`tsx
 * --env-file`、docker env_file、systemd EnvironmentFile）的事，kit 保持干净边界。
 *
 * 帧协议（与 core 侧 do/TunnelRoom 同源语义，勿在此另造）：
 * - 入站 `{v:1,type:'request',requestId,method,path,query,headers,body}`
 * - 出站 `{v:1,type:'response',requestId,status,headers,body}`；body 一律 base64，无体 = null。
 *   core 侧已剥 `/m/<id>/` 前缀（#63「模块恒挂根路径」在隧道形态的落点），帧路径即根挂载路径。
 *
 * SDK 浏览器资产（/sdk/module-sdk.esm.js 等）：host 自供、先于模块业务——对齐部署态
 * 「静态资产先于 worker」优先级（assemble 拷 assets/sdk/，CF 资产机制拦截）。查找用
 * import.meta.resolve 定位 @unself/sdk 包内产物（工作区符号链接 / tarball 安装都成立），
 * 模块包里没有这份文件（main.js 全内联，兄弟目录是模块自己的 dist）。
 *
 * 凭证纪律（#165/#108）：key 明文只活在模块 env，过网只有 hex(SHA-256(key))；
 * core 按 credential_hash 反查定位模块（模块不报 id）。
 *
 * 断线语义：任一断开都回到「重新握手」，每次重连重新核哈希（core 不缓存会话）；
 * 退避只惩罚失败（error）：1s→2s→4s…上限 60s；干净断开（close）立即重试不惩罚。
 * stop() 后不再重连。
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import {
  createDurableObjectRuntime,
  type AlarmStore,
  type DurableObjectBindings,
  type DurableObjectRuntime,
  type VirtualChannelHandle,
} from './do-runtime.js';

// DO 替身的公开面（模块作者在 node 入口声明 durableObjects 时需要这些类型；
// `createDurableObjectRuntime` 供不走 dial-home 的宿主直接复用）。
// 数据库适配器不在本入口（#382 sqlite / #422 PG / 迁移记账）：它们各有独立子路径
// （`@unself/sdk/host/sqlite`、`/host/pg`、`/host/migrations`）。`pg` 是 CJS 包、树摇不掉，
// 留在本入口就会把不用数据库的模块（hello、docs）也拖上一份。
export { createDurableObjectRuntime, createMemoryAlarmStore } from './do-runtime.js';
export type {
  AlarmStore,
  DurableObjectBindings,
  DurableObjectClass,
  DurableObjectIdLike,
  DurableObjectInstance,
  DurableObjectNamespaceLike,
  DurableObjectStubLike,
  WorkersDurableObjectState,
  WorkersDurableObjectStorage,
  WorkersWebSocket,
} from './do-runtime.js';

/** 入站请求帧（core → 模块）。 */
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

/** 出站响应帧（模块 → core）。 */
export interface TunnelResponseFrame {
  v: 1;
  type: 'response';
  requestId: string;
  status: number;
  headers: Record<string, string>;
  body: string | null;
}

/** 心跳帧（模块 → core，#458）：core 回 `{v:1,type:'pong'}`；任意入站帧都算活着。 */
export interface TunnelPingFrame {
  v: 1;
  type: 'ping';
}

/** 入站升级请求帧（core → 模块，#433 WS 直通）：无体，101 协商后的数据走 ws-message 帧。 */
export interface TunnelUpgradeRequestFrame {
  v: 1;
  type: 'upgrade-request';
  requestId: string;
  path: string;
  query: string;
  headers: Record<string, string>;
}

/** 出站升级结果帧（模块 → core）：status 101 = 握手成立，其余 = 模块拒接（转普通响应语义）。 */
export interface TunnelUpgradeResponseFrame {
  v: 1;
  type: 'upgrade-response';
  requestId: string;
  status: number;
  headers: Record<string, string>;
}

/** WS 双向数据帧：body 一律 base64；binary=false 时模块侧解码为 utf8 文本。 */
export interface TunnelWsMessageFrame {
  v: 1;
  type: 'ws-message';
  requestId: string;
  body: string;
  binary: boolean;
}

/** 通道关闭帧：模块或浏览器任一侧断开时对端跟随。 */
export interface TunnelWsCloseFrame {
  v: 1;
  type: 'ws-close';
  requestId: string;
  code?: number;
  reason?: string;
}

/** 反连客户端对底层 WS 的最小要求（node 原生 WebSocket 即满足；测试可注入替身）。 */
export interface WebSocketLike {
  close(): void;
  /** 单一签名（message 带事件、close/error 不带）——真 WebSocket 的重载形态可直接赋给它。 */
  addEventListener(type: string, handler: (event?: { data?: unknown }) => void): void;
  /** 发送出站帧（JSON 字符串）。 */
  send(data: string): void;
}

/** 模块 handler 拿到的执行上下文（CF `ExecutionContext` 的最小等价物）。 */
export interface ModuleExecutionContext {
  /** 响应之后的活（投影/清理）：单进程里就是挂着自己跑完。 */
  waitUntil(promise: Promise<unknown>): void;
  /** 与 CF 同名：本运行时没有「先失败再兜底」的两段式，保留为空实现以对齐签名。 */
  passThroughOnException(): void;
}

/**
 * 模块 env 注入（#382）：自部署时由 host 组装，CF 部署时由平台注入，模块源码两边同一份。
 * 显式项优先于 `process.env`（`process.env` 值恒为字符串，布尔/对象类绑定只能走这里）。
 */
export interface ModuleEnvOptions {
  /** 额外绑定（DB、FILES 等）。 */
  bindings?: Record<string, unknown>;
  /**
   * DO 类 → env 绑定名（如 `{ CHANNEL_ROOM: ChannelRoom, USER_INBOX: UserInbox }`）。
   * 每个绑定得到一个 Node 形状的 namespace 替身；不声明 = env 上没有这些绑定。
   */
  durableObjects?: DurableObjectBindings;
  /** alarm 跨重启账本（`Scheduler` 的 03:00 闹钟）；缺省仅内存。 */
  alarms?: AlarmStore;
}

export interface StartDialHomeOptions {
  /**
   * 模块自身的 HTTP 处理函数（Hono app.fetch 直接传入——同一套路由，不造第二套）。
   * `env` 与 `ctx` 由 host 注入（自部署形态），CF 形态由平台注入：模块写 `(request, env, ctx)`
   * 即可两边同源；不用 env 的模块保持单参签名也能编译（少参数函数可赋值给多参数类型）。
   */
  handler: (
    request: Request,
    env: Record<string, unknown>,
    ctx: ModuleExecutionContext,
  ) => Promise<Response> | Response;
  /** 自部署形态的 env 注入（#382）；不传 = 只注入 `process.env`。 */
  moduleEnv?: ModuleEnvOptions;
  /** core 可达地址；默认读 `UNSELF_CORE_URL`。末尾斜杠容忍。 */
  coreUrl?: string;
  /** 模块凭据明文；默认读 `UNSELF_MODULE_KEY`。 */
  moduleKey?: string;
  /** 本地 HTTP 监听地址（`host:port`）；默认读 `UNSELF_MODULE_ADDR`，再缺省 127.0.0.1:8790。 */
  moduleAddr?: string;
  /**
   * 模块连接清单（issue #349 U8：模块可配置选项）。模块方传入**已解析好的对象**
   * （sdk 不做 yaml/json 解析——解析是模块的活）。连接建立（ready 帧后）由 sdk POST 到
   * `${coreUrl}/api/modules/connect-manifest?keyHash=<hash>` 自报一次：失败不阻塞隧道
   * （catch 后 warn，不重试——下次重连再报）；**缺省 = 零行为**（不发任何 HTTP）。
   */
  manifest?: unknown;
  webSocketImpl?: new (url: string) => WebSocketLike;
  /** 退避等待（测试注入，免真睡）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 自定义 fetch（测试注入用）；缺省用全局 fetch。 */
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  /** SDK 资产目录覆写（测试注入；默认 import.meta.resolve 定位 @unself/sdk 包内产物）。 */
  sdkAssetBase?: URL | null;
  /** 退避首档/上限（毫秒）。 */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /**
   * 应用层心跳间隔（毫秒，缺省 30_000）：连上（ready 帧）后每隔这么久发一帧 ping；
   * 发后 2 倍间隔内没收到任何入站帧（pong 或业务帧）就判死，主动关连接交给既有重连循环。
   * 0 或负数 = 关闭心跳（链路本身有保活的特殊场景）。
   */
  heartbeatIntervalMs?: number;
}

/** 平台库的开通结果（#422）：`dbDsn` 非空 = 走 PG 专属 schema，null = 用自带 sqlite。 */
export interface ProvisionedResources {
  dbDsn: string | null;
}

export interface DialHomeHandle {
  /** 停止重连并关掉本地 HTTP 服务；幂等。 */
  stop: () => void;
  /** 当前是否已建立隧道（诊断用）。 */
  isOnline: () => boolean;
  /** 本地 HTTP 服务实际地址（listen 完成后可用）。 */
  addr: () => string | null;
  /**
   * 实例 id（core 在 connect-manifest 响应下发，契约 modules.md §8「host 负责交给模块」；
   * 与 jwks 同一次往返）。null = 尚未取到（未拨号 / 建连未成）——模块不得回退默认 id 锁 aud，
   * 否则部署在非默认实例 id 下每个请求都 401。
   */
  moduleId: () => string | null;
  /**
   * core 签名公钥（JWKS 对象，T0 下发通道；env 显式值优先）。
   * null = 尚未取到（未拨号 / 建连未成 / core 未配签名钥）——需要验签的接口应 503（fail-closed）。
   */
  coreJwks: () => unknown | null;
  /**
   * 平台库开通信号（#422，与 `MODULE_DB_DSN` 同一次 connect-manifest 往返）：
   * - core 下发非空 `dbDsn` → 兑现 `{ dbDsn }`，同时写进 `env.MODULE_DB_DSN`；
   * - 「确定不会有下发」的三种情形立即兑现 `{ dbDsn: null }`：没有 core 配置（不拨号）、
   *   没传 manifest（不上报）、core 明确回 null（sqlite 后端）；
   * - 上报失败不算兑现：与 jwks 同理等下次重连再报——不猜平台后端，否则模块会锁死
   *   在错的那一侧（真 DSN 来晚一步就只有 sqlite 库了）。
   * 模块入口据此二选一：有 DSN 用 `@unself/sdk/host/pg` 的 `createPostgresD1`，没有就用
   * `@unself/sdk/host/sqlite` 的 `createSqliteD1`。
   */
  provisioned: () => Promise<ProvisionedResources>;
  /**
   * 组装好的模块 env（含注入的 DO namespace 替身）。给入口在启动后做一次性动作用——
   * 例如把 Scheduler 的 GC 闹钟挂上：CF 上由健康检查/安装器触发，Node 上没人触发。
   */
  env: Record<string, unknown>;
}

/** 退避首档（毫秒）：core 重启/短断网的常见窗口，1s 起跳足够。 */
const DEFAULT_BACKOFF_BASE_MS = 1_000;
/** 退避上限（毫秒）：再久也别让模块彻底躺平，1 分钟一探。 */
const DEFAULT_BACKOFF_MAX_MS = 60_000;
/** 心跳间隔（毫秒）：对端静默丢弃连接的常见窗口远小于它，30s 一探足够发现死链路。 */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

/** host 认领的 SDK 浏览器资产（allowlist：无路径拼接，天然免疫目录穿越）。 */
const SDK_ASSET_TYPES = new Map<string, string>([
  ['module-sdk.esm.js', 'text/javascript; charset=utf-8'],
  ['module-sdk.js', 'text/javascript; charset=utf-8'],
]);

/**
 * SDK 资产供应器：/sdk/<已知名> → 吐 @unself/sdk 包内产物字节；其余不认领（返回 null，
 * 落回模块业务）。base = 资产所在目录；null = 供应器整体停用（定位不到包时优雅降级）。
 * 首读后缓存在内存——资产是构建产物，进程生命周期内不变。
 */
export function serveSdkAssetsFrom(
  base: URL | null,
): (path: string) => Promise<Response | null> {
  const cache = new Map<string, ArrayBuffer>();
  return async (path) => {
    if (!base || !path.startsWith('/sdk/')) return null;
    const name = path.slice('/sdk/'.length);
    const contentType = SDK_ASSET_TYPES.get(name);
    if (!contentType) return null; // allowlist 外（含任何 .. 拼接）一律不认领：名字必须精确等于已知名，无路径拼接
    let bytes = cache.get(name);
    if (!bytes) {
      try {
        const u8 = new Uint8Array(await readFile(new URL(name, base)));
        bytes = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
      } catch {
        return null; // 包里没这份产物（如未构建）：不认领，让模块业务自己接
      }
      cache.set(name, bytes);
    }
    return new Response(bytes, { headers: { 'content-type': contentType } });
  };
}

/** 默认资产目录：@unself/sdk 包内产物（dist/）的真实落点；解析不到返回 null（停用）。 */
function defaultSdkAssetBase(): URL | null {
  try {
    return new URL('./', new URL(import.meta.resolve('@unself/sdk/module-sdk.esm.js')));
  } catch {
    return null;
  }
}

/** 字节 → base64（帧体统一 base64，跨语言安全）。 */
const bytesToBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
/** base64 → 字节。 */
const base64ToBytes = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'));

/** key 明文的唯一去处：算成哈希 → 过网。明文不出本文件。 */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 起 node 宿主 + 反连客户端，返回停止句柄。本函数不阻塞：宿主 listen 后立即返回，
 * 反连在后台自维持（断线退避重连）。`UNSELF_CORE_URL` 与 `UNSELF_MODULE_KEY` 任一缺失
 * = 只跑本地 HTTP 不拨号（零回归语义：hello 历史上无 core 也能单跑）。
 */
export function startDialHome(options: StartDialHomeOptions): DialHomeHandle {
  const env = process.env;
  const coreUrl = (options.coreUrl ?? env.UNSELF_CORE_URL ?? '').replace(/\/+$/, '');
  const moduleKey = options.moduleKey ?? env.UNSELF_MODULE_KEY ?? '';
  const addrText = options.moduleAddr ?? env.UNSELF_MODULE_ADDR ?? '127.0.0.1:8790';
  const [host, portText] = addrText.includes(':') ? addrText.split(/:(?=[^:]*$)/) : ['127.0.0.1', addrText];
  const WebSocketCtor =
    options.webSocketImpl ?? (globalThis.WebSocket as unknown as new (url: string) => WebSocketLike);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const backoffBase = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMax = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const heartbeatInterval = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const sdkAssets = serveSdkAssetsFrom(options.sdkAssetBase ?? defaultSdkAssetBase());
  /** manifest 自报用 fetch（测试注入；缺省全局 fetch）。 */
  const reportFetch: (input: string, init?: RequestInit) => Promise<Response> =
    options.fetchImpl ?? ((input, init) => fetch(input, init));

  /** env 显式给的公钥（覆盖建连下发）；无 = null。 */
  const envJwks = process.env.CORE_JWKS_JSON?.trim() || null;
  let jwks: unknown | null = envJwks ? JSON.parse(envJwks) : null;
  /** 实例 id：core 侧注册时定死，随 connect-manifest 响应下发（无显式 env 覆盖语义）。 */
  let instanceId: string | null = null;
  /** 专属库连接串（#422）：core 下发才非空；只在进程内存，不落日志。 */
  let dbDsn: string | null = null;
  /**
   * 开通信号的兑现器（#422）：第一个成功的 connect-manifest 响应、或「确定不会有下发」时
   * 兑现一次，之后就置 null（后续重连的响应只更新 env，不再重复兑现）。
   */
  let settleProvisioned: ((value: ProvisionedResources) => void) | null = null;
  const provisioned = new Promise<ProvisionedResources>((resolve) => {
    settleProvisioned = resolve;
  });
  const settleProvisionedOnce = (): void => {
    const settle = settleProvisioned;
    if (!settle) return;
    settleProvisioned = null;
    settle({ dbDsn });
  };

  /**
   * manifest 自报（#349 U8）：ready 后把模块配置清单 POST 给 core（keyHash 定位模块）。
   * 响应体带 `jwks`、实例 `id`（T0：同一次往返，契约 modules.md §8 身份·反连通道）与
   * 专属库连接串 `dbDsn`（#422，自托管形态，见 docs/modules.md §4.2）：
   * 解析成功则更新句柄，模块经 `coreJwks()` 读公钥、`moduleId()` 读实例 id；
   * 实例 id 同时写进共享 moduleEnv 的 `MODULE_ID`（与 CF 装配态 installer 注入的 vars 同名同义，
   * 模块源码两形态同一份：锁 aud / 分存储子域用）；`dbDsn` 写进 `MODULE_DB_DSN`（#422，
   * 同一往返同一规则）；失败 / 字段缺失不覆盖已有值，
   * 由模块侧 fail-closed（id 缺失不锁 aud，验签接口 503），下次重连再取。本调用只在带 manifest 时发生；
   * 无 manifest 模块不走这条路（下发的 jwks / id 拿不到，回 env / 后续通道）。
   * 尽力而为：失败 warn 不阻塞隧道、不重试（下次重连再报）；缺省 manifest = 不发任何 HTTP。
   */
  async function reportManifest(hash: string, manifest: unknown): Promise<void> {
    try {
      const res = await reportFetch(`${coreUrl}/api/modules/connect-manifest?keyHash=${hash}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(manifest),
      });
      if (!res.ok) {
        console.warn(`module-sdk: manifest 上报未成功（HTTP ${res.status}），将在下次重连时再报`);
        return;
      }
      const body = (await res.json().catch(() => null)) as {
        id?: unknown;
        jwks?: unknown;
        dbDsn?: unknown;
      } | null;
      // env 显式值优先（契约）：下发值不覆盖；只在拿到新对象且无 env 值时才更新。
      // null / 畸形不清空已有值（换钥看 kid，不设空窗）。
      if (!envJwks && body && typeof body === 'object' && body.jwks && typeof body.jwks === 'object') {
        jwks = body.jwks;
        // 与 MODULE_ID 同点同步写共享 env：CF 装配态 vars 对 handler 和 DO 都可见，
        // 自托管形态若只留在闭包里，DO 内验签面读不到 CORE_JWKS_JSON（chat 实测：inbox 401 / 房间 503）。
        moduleEnv.CORE_JWKS_JSON = JSON.stringify(body.jwks);
      }
      // 实例 id：非空字符串才收（core 定死的注册 id，无 env 覆盖语义）；写共享 env 供业务直读。
      if (body && typeof body.id === 'string' && body.id.length > 0) {
        instanceId = body.id;
        moduleEnv.MODULE_ID = body.id;
      }
      // 专属库连接串（#422）：与 MODULE_ID 同一往返、同一规则——非空字符串才收，null 不清空
      // （sqlite 后端的 core 回 null，模块回退自带 sqlite，见 docs/modules.md §4.2）。
      if (body && typeof body.dbDsn === 'string' && body.dbDsn.length > 0) {
        dbDsn = body.dbDsn;
        moduleEnv.MODULE_DB_DSN = body.dbDsn;
      }
      // 一次成功的往返就够兑现开通信号：dbDsn 缺失 / null 都代表「平台没给」（含 sqlite 后端）。
      settleProvisionedOnce();
    } catch (error) {
      console.warn(`module-sdk: manifest 上报失败，将在下次重连时再报：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---- 模块 env：`process.env` 打底，显式绑定覆盖，DO namespace 替身注入（#382） ----
  const moduleEnv: Record<string, unknown> = {
    ...env,
    ...(options.moduleEnv?.bindings ?? {}),
  };
  const doRuntime: DurableObjectRuntime = createDurableObjectRuntime({
    env: moduleEnv,
    ...(options.moduleEnv?.alarms ? { alarms: options.moduleEnv.alarms } : {}),
  });
  for (const [binding, cls] of Object.entries(options.moduleEnv?.durableObjects ?? {})) {
    moduleEnv[binding] = doRuntime.namespace(binding, cls);
  }
  /** 模块 handler 的第二/第三个参数：两条入口（本地 HTTP、隧道帧）用同一份。 */
  const moduleCtx: ModuleExecutionContext = {
    waitUntil: (promise) => {
      void promise;
    },
    passThroughOnException: () => {},
  };
  const callHandler = (request: Request): Promise<Response> | Response =>
    options.handler(request, moduleEnv, moduleCtx);

  // ---- 本地 HTTP 宿主：模块业务的路，隧道帧也走同一 handler（同一条路由，不造第二套） ----
  let server: Server | null = null;
  let addrNow: string | null = null;
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const request = new Request(`http://${req.headers.host ?? addrText}${req.url ?? '/'}`, {
      method: req.method ?? 'GET',
      headers: req.headers as Record<string, string>,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });
    // SDK 资产先于模块业务（部署态同优先级：静态资产先于 worker）
    const response = (await sdkAssets(new URL(request.url).pathname)) ?? (await callHandler(request));
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(Number(portText), host, () => {
    const { address, port } = server!.address() as AddressInfo;
    addrNow = `${address}:${port}`;
  });

  /**
   * WebSocket upgrade（#382）：模块的 DO 只能在 `WebSocketPair` + 101 的平台上建连，
   * 这里把真 socket 接上去。与普通 HTTP 分开的原因：普通路径会重读 body，
   * 而 upgrade 的元数据（`Upgrade`/`Connection` 头 + 已握手前的裸 socket）只能从
   * `node:http` 的 upgrade 事件拿。
   */
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    void (async () => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
      const request = new Request(`http://${req.headers.host ?? addrText}${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        headers,
      });
      await doRuntime.handleUpgrade(request, req, socket, head, callHandler);
    })().catch(() => {
      try {
        socket.destroy();
      } catch {
        // 已被对端关掉。
      }
    });
  });

  // ---- 反连客户端：coreUrl+key 齐才拨号 ----
  if (!(coreUrl && moduleKey && WebSocketCtor)) {
    // 不拨号 = 永远拿不到下发：开通信号直接兑现 null，模块入口不会卡在等信号上。
    settleProvisionedOnce();
    return {
      stop: () => {
        server?.close();
        void doRuntime.close();
      },
      isOnline: () => false,
      addr: () => addrNow,
      moduleId: () => instanceId,
      coreJwks: () => jwks,
      provisioned: () => provisioned,
      env: moduleEnv,
    };
  }

  // 没有 manifest 就不上报，也就没有下发连接串的往返：同样立即兑现 null（sqlite 落点）。
  if (options.manifest === undefined) settleProvisionedOnce();

  let stopped = false;
  let socket: WebSocketLike | null = null;
  let online = false;
  /** 心跳周期表（发 ping）与看门狗（判死）：同一时刻至多一条连接，故放外层供 stop() 清。 */
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatWatchdog: ReturnType<typeof setTimeout> | null = null;

  /** 清心跳：停表 + 撤看门狗。close/error/stopped 三条收尾路径都走这里，不留悬挂 timer。 */
  function stopHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (heartbeatWatchdog) {
      clearTimeout(heartbeatWatchdog);
      heartbeatWatchdog = null;
    }
  }

  /** 任意入站帧 = 连接还活着（#458）：撤掉本轮看门狗，等下一轮 ping 再重新计时。 */
  function noteFrameAlive(): void {
    if (!heartbeatWatchdog) return;
    clearTimeout(heartbeatWatchdog);
    heartbeatWatchdog = null;
  }

  /**
   * 启动心跳（ready 帧之后）：每 heartbeatInterval 发一帧 ping；首次 ping 开一个 2 倍间隔的
   * 看门狗，期间任何入站帧都会撤掉它（下一轮 ping 再开新窗口）。看门狗到期 = 链路被静默丢弃
   * （close/error 都不来），主动 ws.close() 让 close 事件触发 settle，既有 while 重连接手。
   */
  function startHeartbeat(ws: WebSocketLike): void {
    stopHeartbeat();
    if (!(heartbeatInterval > 0)) return;
    heartbeatTimer = setInterval(() => {
      try {
        ws.send(JSON.stringify({ v: 1, type: 'ping' } satisfies TunnelPingFrame));
      } catch {
        // 发送失败 = 连接已死：close 钩子或看门狗接手，不在此重复收摊。
      }
      // 只开一个窗口：窗口内没帧就判死；有帧（noteFrameAlive）撤掉，下轮 ping 再开新窗口。
      if (!heartbeatWatchdog) {
        heartbeatWatchdog = setTimeout(() => {
          heartbeatWatchdog = null;
          try {
            ws.close();
          } catch {
            // 关不上也无妨：close 事件若真不来，下一轮 ping 仍会再试。
          }
        }, heartbeatInterval * 2);
      }
    }, heartbeatInterval);
  }

  /** 帧 → 真请求：core 侧已剥 /m/<id> 前缀（#63「模块恒挂根路径」，剥前缀是 core 的活）。 */
  function frameToRequest(frame: TunnelRequestFrame): Request {
    const path = frame.path || '/';
    const query = frame.query ? `?${frame.query}` : '';
    const headers = new Headers(frame.headers ?? {});
    const body =
      frame.body === null || frame.method === 'GET' || frame.method === 'HEAD'
        ? undefined
        : base64ToBytes(frame.body);
    return new Request(`https://module.internal${path}${query}`, {
      method: frame.method,
      headers,
      body,
    });
  }

  /** 升级通道表（#433）：requestId → 虚拟桥把手；隧道断开时逐个收摊。 */
  const channels = new Map<string, VirtualChannelHandle>();

  /** 隧道断开收摊：所有虚拟通道按对端关闭语义通知 DO，不留悬挂通道。 */
  function closeAllChannels(): void {
    for (const [requestId, channel] of channels) {
      channels.delete(requestId);
      try {
        channel.deliverClose(1001, 'tunnel closed', false);
      } catch {
        // DO 侧收摊失败不阻塞其余通道
      }
    }
  }

  /** 升级请求帧 → 虚拟桥：DO 内部照常 pair + accept + 101，数据面由帧搬运。 */
  async function handleUpgradeFrame(socketLike: WebSocketLike, frame: TunnelUpgradeRequestFrame): Promise<void> {
    // DO 侧用 Upgrade 头识别 WS 请求（同 CF 语义），帧里不携带时补上；
    // undici 构造 Request 不会剥这个头（壳侧 dial-in 同样构造可用）。
    const headers = new Headers(frame.headers ?? {});
    if (!headers.has('upgrade')) headers.set('upgrade', 'websocket');
    if (!headers.has('connection')) headers.set('connection', 'Upgrade');
    const query = frame.query ? `?${frame.query}` : '';
    const request = new Request(`https://module.internal${frame.path || '/'}${query}`, {
      method: 'GET',
      headers,
    });
    let result: { response: Response; channel?: VirtualChannelHandle };
    try {
      result = await doRuntime.handleVirtualUpgrade(request, callHandler);
    } catch {
      try {
        socketLike.send(
          JSON.stringify({
            v: 1,
            type: 'upgrade-response',
            requestId: frame.requestId,
            status: 500,
            headers: { 'content-type': 'application/json' },
          } satisfies TunnelUpgradeResponseFrame),
        );
      } catch {
        // 连接已死，close 钩子接手重连
      }
      return;
    }
    if (result.channel) {
      // 101：server 槽的出站数据全部转 ws-message 帧（base64）回 core。
      channels.set(frame.requestId, result.channel);
      result.channel.server.attachVirtualSink((data) => {
        const binary = typeof data !== 'string';
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        try {
          socketLike.send(
            JSON.stringify({
              v: 1,
              type: 'ws-message',
              requestId: frame.requestId,
              body: bytesToBase64(bytes),
              binary,
            } satisfies TunnelWsMessageFrame),
          );
        } catch {
          // 发送失败 = 隧道已死，close 钩子会收摊
        }
      });
      try {
        socketLike.send(
          JSON.stringify({
            v: 1,
            type: 'upgrade-response',
            requestId: frame.requestId,
            status: 101,
            headers: {},
          } satisfies TunnelUpgradeResponseFrame),
        );
      } catch {
        // 同上
      }
      return;
    }
    // 模块拒接：非 101 响应转普通响应帧，壳侧按 HTTP 语义回给浏览器。
    try {
      const buffer = await result.response.arrayBuffer();
      socketLike.send(
        JSON.stringify({
          v: 1,
          type: 'response',
          requestId: frame.requestId,
          status: result.response.status,
          headers: Object.fromEntries(result.response.headers.entries()),
          body: buffer.byteLength > 0 ? bytesToBase64(new Uint8Array(buffer)) : null,
        } satisfies TunnelResponseFrame),
      );
    } catch {
      // 同上
    }
  }

  async function handleFrame(socketLike: WebSocketLike, raw: string): Promise<void> {
    let frame: TunnelRequestFrame | TunnelUpgradeRequestFrame | TunnelWsMessageFrame | TunnelWsCloseFrame;
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      return; // 坏帧丢弃：不让一条垃圾消息打断隧道
    }
    if (frame?.v !== 1 || !frame.requestId) return;
    // ws 双向帧（#433）：upgrade-request 建桥，ws-message/ws-close 走既有桥
    if (frame.type === 'upgrade-request') {
      void handleUpgradeFrame(socketLike, frame);
      return;
    }
    if (frame.type === 'ws-message') {
      const channel = channels.get(frame.requestId);
      if (!channel) return; // 通道已收摊：迟到帧丢弃
      const bytes = base64ToBytes(frame.body);
      channel.deliverMessage(
        frame.binary === true
          ? new Uint8Array(bytes).buffer
          : new TextDecoder().decode(bytes),
      );
      return;
    }
    if (frame.type === 'ws-close') {
      const channel = channels.get(frame.requestId);
      if (channel) {
        channels.delete(frame.requestId);
        channel.deliverClose(frame.code ?? 1000, frame.reason ?? '', true);
      }
      return;
    }
    if (frame.type !== 'request') return; // 未知帧类型：丢弃（fail-closed，不猜语义）
    let response: TunnelResponseFrame;
    try {
      // SDK 资产先于模块业务（与本地 HTTP 同优先级；core 已剥前缀，帧路径即根路径）
      const asset = await sdkAssets(frame.path || '/');
      const res = asset ?? (await callHandler(frameToRequest(frame)));
      const buffer = await res.arrayBuffer();
      response = {
        v: 1,
        type: 'response',
        requestId: frame.requestId,
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: buffer.byteLength > 0 ? bytesToBase64(new Uint8Array(buffer)) : null,
      };
    } catch {
      response = {
        v: 1,
        type: 'response',
        requestId: frame.requestId,
        status: 500,
        headers: { 'content-type': 'application/json' },
        body: bytesToBase64(new TextEncoder().encode(JSON.stringify({ error: 'module handler failed' }))),
      };
    }
    try {
      socketLike.send(JSON.stringify(response));
    } catch {
      // 发送失败 = 连接已死，close 钩子会接手重连
    }
  }

  /** 一次连接尝试：握手 → 保持到断开。干净断开 resolve、出错 reject（外层区分惩罚）。 */
  function attempt(hash: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // 模块不报 id：core 凭 keyHash 反查定位（#108 env 契约 = 地址 + key 两项）
      const wsUrl = `${coreUrl.replace(/^http/, 'ws')}/api/modules/connect-ws?keyHash=${hash}`;
      let ws: WebSocketLike;
      try {
        ws = new WebSocketCtor(wsUrl);
      } catch (error) {
        reject(error);
        return;
      }
      socket = ws;
      let settled = false;
      let reported = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        online = false;
        stopHeartbeat();
        // 隧道断开：虚拟通道全部收摊（#433），避免 DO 端挂死连接。
        closeAllChannels();
        fn();
      };
      ws.addEventListener('message', (event) => {
        // 任意入站帧（pong / 业务帧）都算连接活着：先撤看门狗再处理帧。
        noteFrameAlive();
        // ready 帧只表示握手成立（core 侧已核哈希）；其余按请求帧处理
        const data = typeof event?.data === 'string' ? event.data : '';
        if (data === '' || data.includes('"type":"ready"')) {
          online = true;
          // ready = 建连成功，启动应用层心跳（#458）
          startHeartbeat(ws);
          // manifest 自报（#349 U8）：ready 即报、每条连接至多一次；不 await（不阻塞帧处理）
          if (options.manifest !== undefined && !reported) {
            reported = true;
            void reportManifest(hash, options.manifest);
          }
          return;
        }
        void handleFrame(ws, data);
      });
      ws.addEventListener('close', () => {
        if (socket === ws) socket = null;
        settle(resolve);
      });
      ws.addEventListener('error', () => {
        if (socket === ws) socket = null;
        settle(() => reject(new Error('tunnel socket error')));
      });
    });
  }

  void (async () => {
    const hash = await sha256Hex(moduleKey);
    let delay = backoffBase;
    while (!stopped) {
      try {
        await attempt(hash);
        if (stopped) return;
        // 正常断开（core 侧关闭）：立刻重试一次，不惩罚
        delay = backoffBase;
      } catch {
        if (stopped) return;
        await sleep(delay);
        delay = Math.min(delay * 2, backoffMax);
      }
    }
  })();

  return {
    stop() {
      stopped = true;
      online = false;
      stopHeartbeat();
      closeAllChannels();
      try {
        socket?.close();
      } catch {
        // 关不上也无所谓：stopped 已置位，循环不会再连
      }
      socket = null;
      server?.close();
      void doRuntime.close();
    },
    isOnline: () => online,
    addr: () => addrNow,
    moduleId: () => instanceId,
    coreJwks: () => jwks,
    provisioned: () => provisioned,
    env: moduleEnv,
  };
}
