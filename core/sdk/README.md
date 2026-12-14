# @unself/sdk

unself 模块 SDK（模块作者唯一要装的包）：模块页 ↔ core 的 postMessage 握手、模块 token 验签、
Core API 存储代理客户端与主题契约客户端。

## 安装

```sh
npm i @unself/sdk
```

唯一运行期依赖是 `jose`（JWT 验签）；契约包（`core/contracts`）已在**构建期内联**进发布产物，
第三方无需（也不应）单独安装它。本包不要求 workspace。

## 浏览器侧资产（平台注入，不要自带）

模块页用的浏览器资产 `module-sdk.esm.js` 随本包发布，但由**平台在部署期注入**
（与 core 同版本，见 `docs/modules.md` §9）。模块页按相对路径引用：

```ts
import { createModuleSDK, resolveShellOrigin } from './sdk/module-sdk.esm.js';
```

## worker 侧用法

模块后端把本包**打进自己的 `worker.js`**（决策 #60：一切依赖 bundle 进产物，零运行时装包）：

```ts
import { createCoreApiStorage, verifyModuleToken } from '@unself/sdk';
```

## node 宿主入口（`@unself/sdk/host` 与三个数据库子路径）

自部署形态的模块入口从这四个子路径取东西。**四个入口分开打包**，各自只带自己的运行期依赖：

| 入口 | 内容 | external | 产物 |
|---|---|---|---|
| `@unself/sdk/host` | `startDialHome`、`serveSdkAssetsFrom`、隧道帧类型，以及 `createDurableObjectRuntime`、`createMemoryAlarmStore` 与 DO 替身类型 | `ws` | `dist/host.js` |
| `@unself/sdk/host/sqlite` | `createSqliteD1` + `SqliteD1*` 类型 | 无 | `dist/sqlite-d1.js` |
| `@unself/sdk/host/pg` | `createPostgresD1` + `Pg*` / `PostgresD1*` 类型 | `pg` | `dist/pg-d1.js` |
| `@unself/sdk/host/migrations` | `applyModuleMigrations`、`readModuleMigrations` + `ModuleMigration*` 类型 | 无 | `dist/d1-migrations.js` |

**不用数据库的模块只 import `@unself/sdk/host`**（hello、docs 这类）：

```ts
import { startDialHome } from '@unself/sdk/host';
```

反连隧道自带应用层心跳（issue #458）：连上后每 `heartbeatIntervalMs`（缺省 30 秒）发一帧 ping，发出后 2 倍间隔内没收到任何入站帧（pong 或业务帧）就判定链路已死并主动断开，交给既有重连循环；`heartbeatIntervalMs: 0` 可关闭。

为什么要分开：`pg` 是 CJS 包，esbuild 对它树摇不掉——数据库适配器都挂在 `host` 上时，不碰库的模块也会被拖上一份 `pg`。看到 DSN 才用库的模块按需取：

```ts
import { createPostgresD1 } from '@unself/sdk/host/pg';
import { createSqliteD1 } from '@unself/sdk/host/sqlite';
import { applyModuleMigrations } from '@unself/sdk/host/migrations';
```

旧版 `@unself/sdk/host` 上的数据库再导出已删除（没有兼容层，0.5 → 0.6 属破坏性变更）。

## verifyModuleToken（模块后端验签，§5.2 B 方案）

```ts
verifyModuleToken(token, {
  coreJwksJson: string, // Core GET /.well-known/jwks.json 响应体 JSON 序列化（部署期注入 vars，零运行时网络）
  audience: string,     // 期望 audience（= 模块 id；aud 锁定防跨模块重放）
})
```

内部 `createLocalJWKSet(JSON.parse(coreJwksJson))` + `jwtVerify(token, jwks, { audience })`，
再经 `ModuleTokenClaimsSchema.parse` 解析；返回 `ModuleTokenClaims`。
audience 不匹配、签名失败或 claims 形状不符均抛错（调用方回 401）。

## 开发（本仓库内）

```sh
pnpm --filter @unself/sdk build     # 产出 dist/（包入口 + .d.ts + 浏览器 ESM/IIFE 资产）
pnpm --filter @unself/sdk test      # 行为测试
pnpm --filter @unself/sdk typecheck
```

浏览器侧资产是**单一真源**：安装器装配只从 `dist/` 复制（issue #283），不二次构建。
