# calendar 模块

日历模块，本期做「编辑日程」：读取一条日程、按版本号乐观锁改字段、通过变更流提示他人改动。

## 目录

- `src/`：worker 入口（`index.ts`）、node 入口（`main.ts`）、认证、路由、事件读写与校验
- `frontend/`：Vue 前端，含 409 对比横幅与操作触发式变更提示
- `test/`：真 SQLite 跑真迁移的路由级集成测试
- `migrations/calendar/`：D1 迁移
- `scripts/build.mjs`：打包 node/worker 双入口、校验 manifest
- `Dockerfile` / `compose.yml` / `.dockerignore`：本地容器分发（镜像只装 npm 包、跑同一 node 入口）

## 接口

- `PATCH /api/events/:id`：改字段，必带 `baseVersion`（提交时的基准版本，与删除侧同名）；200 回 `{ event, version }`，409 回 `{ error: version_conflict, event, version, actorName }`
- `GET /api/events/:id`：读详情，软删一律 404。归模块自有：变更流只给 eventId，撞车对比必须靠它取完整日程；后续查组若有详情接口再统一口径。
- `GET /api/events/changes?since=`：变更流，`since` 含当毫秒，cursor 只前进，单次上限 200
- `GET /api/events?from=&to=&keyword=`：日程窗口查询（含 RRULE 展开与排序，上限 500 条），详情仍走 `GET /api/events/:id`
- `POST /api/feed-token`：生成订阅链接，200 回 `{ feedPath }`；`DELETE /api/feed-token` 撤销；`GET /api/feed/:token.ics` 输出日历（挂 `/api/` 下：装配态非 `/api/` 的 GET 由静态资产层接管）。数据库只存令牌 SHA-256 哈希。
- `GET /api/health`、`GET /life/export`、`POST /life/purge`：平台约定接口

## 运行

worker 态（wrangler）：

```bash
pnpm --filter @unself/calendar dev
```

起 worker 跑在 8787，读模块根目录 `.dev.vars` 里的 `CORE_JWKS_JSON` 与 `CORE_ISSUER`（不配则需认证的接口一律 503）。

node 态（自部署）：

```bash
pnpm --filter @unself/calendar build
MODULE_ID=calendar pnpm --filter @unself/calendar start
```

`MODULE_ID` 必须显式给（实例 id fail-closed，缺了启动即报错退出）；数据落点随 core 走：
握手拿到平台库 DSN（`MODULE_DB_DSN`，core 为 PG 后端时下发专属 schema）就跑 PG，
否则落本机 SQLite（默认 `~/.unself/modules/<MODULE_ID>.sqlite`，`UNSELF_MODULE_DB_PATH` 可覆盖）；
两套迁移各自记账：`migrations/calendar`（SQLite 形态）/ `migrations/calendar-pg`（PostgreSQL 形态）。
配了 `UNSELF_CORE_URL` / `UNSELF_MODULE_KEY` 才反连，否则只跑本地 HTTP（默认 127.0.0.1:8790）。

Docker 分发：

```bash
pnpm --filter @unself/calendar pack --pack-destination app/modules/calendar
cp app/modules/calendar/.env.example app/modules/calendar/.env  # 填 CORE 地址/key 与 MODULE_ID
docker compose -f app/modules/calendar/compose.yml up --build
```

镜像只装打包好的 npm 模块（`unself-calendar-*.tgz`）并跑同一个 node 入口；compose 显式
`UNSELF_MODULE_ADDR: 0.0.0.0:8791`（默认只听 127.0.0.1，端口映射打不通）。

前端：

```bash
pnpm --filter @unself/calendar-frontend dev
```

真接口需在工作台或 `frontend/public/dev-shim.html` 里打开，由壳注入 token。

本地 D1 不会自动跑迁移，需先执行 `migrations/calendar/0001_events.sql` 并插入测试行；node 态启动时自动跑迁移（sdk 记账表 `calendar_migrations`）。

编辑不限创建者：任何登录成员都能改，每次改动写一条变更流水（`actor_id`、`actor_name`、`from/to_version`、`changed_fields`），409 时靠最近一条流水告诉前端是谁改的。

### 查询接口本地联调

以下步骤复用 node 入口的本地 SQLite 库（启动时自动跑迁移），不需要 Cloudflare 账号；样例是虚构数据。样例行插入见 `scripts/query-sample.sql`（含 0001 全部列）。

生成本机开发身份：

```bash
node frontend/scripts/dev-token.mjs
```

脚本打印的假壳地址带 token，只在本机使用；不要提交或分享 token、密钥和 `.dev.vars`。然后启动后端：

```bash
MODULE_ID=calendar pnpm --filter @unself/calendar dev
```

前端另起：

```bash
pnpm --filter @unself/calendar-frontend dev
```

查询样例可使用 `GET /api/events?from=1795622400000&to=1795708800000`（上海时间 2026-11-26）。登录后应查到跨天值班、全天培训、取消的会议和项目会议，已删除日程不出现。

## 已知限制

- 订阅令牌不过期；停用成员无法自撤已发出的订阅链接（撤销需要登录态，走 `DELETE /api/feed-token`）。
- 订阅链接即凭证：拿到链接即拥有该实例全部日程（含软删除之外的所有数据）的读权限，请勿外传；泄露后在页面上「撤销订阅」换新链接，旧链接立即失效。
- 默认日志级别（info）下，Wrangler 会把每次请求路径（含订阅令牌明文）写进日志；本地启动命令建议带 `--log-level warn`，部署环境按平台日志策略自查。
- 查询超 500 条返回 400（`too_many_events`）要求缩小范围，是报错不是截断。

## 校验与产物

```bash
pnpm --filter @unself/calendar typecheck
pnpm --filter @unself/calendar test
pnpm --filter @unself/calendar build   # dist/main.js + dist/worker.js（manifest.json 在包根，只校验不产副本）
```

## 部署变量

容器/装配态注入 `MODULE_ID`（实例 id，也是 token 的 aud）、`CORE_JWKS_JSON`、可选
`CORE_ISSUER`。实例 id fail-closed：worker 态缺失时需认证接口一律 503 `module id not
provisioned`，node 态缺失时启动即退出——不回退 `manifest.id`（契约 modules.md §8）。

## 清单要点

数据面直连专属库（装配态是专属 D1 绑定 `env.DB`，自部署换成自带 sqlite 或 core 下发的 PG
schema 换绑），不经过 Core API 的 storage 代理。所以清单里不声明 `permissions`——没有要向
平台申请的权限词，日程、订阅令牌、变更流水全在模块自己的库里。
