# @unself/chat

EdgeChat 频道聊天模块：频道 / 私信、@提醒与未读计数、消息转发与撤回、附件上传、GC 定时清理。
同一份业务代码（`worker/src/`）跑两种运行体——CF 装配态由平台注入 D1 / KV / 三个 DO，
自部署态由 `@unself/sdk/host` 补齐同样的 env。

## 目录

```
worker/src/      业务本体（Hono app + 三个 Durable Object）；CF worker 入口 index.js
src/main.ts      node 入口：建库 → 迁移 → 装配 → 反连 core（发布走 dist/main.js，bin unself-chat）
src/static.ts    模块页静态伺服（包内 assets/frontend，挂在业务路由之前）
migrations/chat    上游 schema 的 SQLite 形态（D1 / 自带 sqlite 用）
migrations/chat-pg 同表同索引的 PostgreSQL 形态（core 下发专属 schema 时用）
frontend/        前端源码，构建产物进包内 assets/frontend
scripts/build.mjs 发布产物构建：dist/main.js + dist/worker.js + dist/licenses
MIGRATION-NOTES.md 与上游 `aozorae/Edgechat@29978c2` 的逐文件出处、改动清单
licenses/        随包分发的依赖许可文本
Dockerfile / compose.yml / .env.example  docker 跑法（镜像 = 包的薄壳）
```

## 清单要点

- 上游与许可：fork 自 `aozorae/Edgechat`，本模块整体 **GPL-3.0-only**（清单所在包的 SPDX 头、
  各文件的 `Source:` 行与 `MIGRATION-NOTES.md` 是出处链；自研的 unself 集成层文件是
  AGPL-3.0-only，逐文件头标注）。
- `permissions` 申请 `storage` + `notify` 两词：它们对应 Core API 的两组端点——`storage` 是模块
  键值代理（`/api/module-api/storage/*`，get/put/delete/list），`notify` 是向成员发站内通知
  （`/api/module-api/notify`）。没有声明的词调对应端点会被 403，所以按「要用的面」申报。
  当前代码里两处都没有调用点：聊天数据面直连自己的库（`env.DB`，随落点换绑），未读与 @提醒
  走模块自有的 `USER_INBOX` Durable Object。

## env

| 变量 | 必填 | 说明 |
|---|---|---|
| `UNSELF_CORE_URL` | 反连时 | core 可达地址；缺了只跑本地 HTTP |
| `UNSELF_MODULE_KEY` | 反连时 | 管理台「生成接入码」给出的凭据明文；core 只存哈希 |
| `MODULE_ID` | 否 | 实例 id：反连态由 sdk/host 握手写入 env；CF 装配态由装配器 vars 注入 |
| `MODULE_DB_DSN` | 否 | 显式给平台库连接串，跳过等握手 |
| `UNSELF_MODULE_DB` | 否 | 自带 sqlite 文件路径，默认包内 `.data/chat.db`（容器里指到卷） |
| `UNSELF_MODULE_ADDR` | 否 | 本地监听地址，默认 `127.0.0.1:8790`（compose 已显式改 `0.0.0.0:8790`） |

## 跑法

```bash
# 仓库内开发（构建后在本地起 node 入口；无 core 配置就只跑本地 HTTP）
pnpm --filter @unself/chat build
cp app/modules/chat/.env.example app/modules/chat/.env   # 填反连两项
pnpm --filter @unself/chat dev

# docker（构建上下文要有 pnpm pack 出来的 tarball）
pnpm --filter @unself/chat pack --pack-destination app/modules/chat
docker compose -f app/modules/chat/compose.yml up --build
```

数据落点两态：没拿到平台库 DSN 时落自带 sqlite（本地单跑立刻可用）；反连握手兑现
`provisioned()` 后开 PG、跑 `migrations/chat-pg`、把 `env.DB` 换绑过去。两套迁移目录各自
独立记账（`<模块>_migrations` 按文件名跳过）。

## 校验

```bash
pnpm --filter @unself/chat typecheck
pnpm --filter @unself/chat test
pnpm --filter @unself/chat build   # dist/main.js + dist/worker.js + dist/licenses（manifest.json 在包根，只校验不产副本）
```
