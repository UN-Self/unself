# calendar 模块

日历模块，每人独立日历：发布、邀请/订阅、改期即发新事件，iCal 按人导出。

## 目录

- `src/`：worker 入口（`index.ts`）、node 入口（`main.ts`）、认证、路由、事件读写与校验
- `frontend/`：Vue 前端，日历视图、邀请弹窗与分享卡片落地页
- `test/`：真 SQLite 跑真迁移的路由级集成测试
- `migrations/calendar/`：D1 迁移
- `scripts/build.mjs`：打包 node/worker 双入口、校验 manifest
- `Dockerfile` / `compose.yml` / `.dockerignore`：本地容器分发（镜像只装 npm 包、跑同一 node 入口）

## 接口

**0.5.0 起是每人独立日历**：列表只回「我发布的」∪「我接受了的」；改一条事件 = 发布一条新事件；
被邀请的人不能改，只能联系发布者。

- `GET /api/events?from=&to=&keyword=`：我的日历窗口查询（含 RRULE 展开与排序，上限 500 条）。每项带 `relation`（owner/shared）、`shareState`、`struck`（划线态：发布者删了/改期替换了/取消了）
- `POST /api/events`：发布。同标题（去首尾空格、忽略大小写）+ 同起止 + 同全天的已存在时 200 回 `{ event, duplicate: true }`，不重复建
- `PATCH /api/events/:id`：发布者改期 = **发布新事件**，201 回 `{ event, previousId }`；旧那条标 `status='replaced'`；参与人的关系搬到新事件上并**保留原表态**（accepted 还是 accepted、pending 还是 pending，`invitedAt`/`respondedAt` 不变）；已拒绝的人不搬（不再重新打扰）。非发布者 403
- `DELETE /api/events/:id`：发布者删 = 软删（自己被邀请的人看到的是划线态）；接受者删 = 只摘掉自己那条关系（`detached: true`），事件行不动。前端已接受者退出 = 回复拒绝（`POST /api/events/:id/respond`，`state: 'declined'`），关系行保留 declined 态，组织者名单显示已拒绝。
- `GET /api/events/:id`：发布者或被邀请过的人可见，其余 404。能看这条的人（发布者 + 有参与关系的人）都回 `{ event, attendees }`——名单全员可见。`attendees` 是 `[{ userId, state, invitedAt, respondedAt }]`（state 为 pending/accepted/declined，时间为毫秒数，未表态时 `respondedAt` 为 null），已拒绝的人也在名单里（`state='declined'`）。发布者本人不在 `attendees` 里（发起者身份见 `event.organizerId`），所以条目上不带发起者字段
- `POST /api/events/:id/invite`：发布者邀请某人（body `{ userId }`），落一条 `pending`
- `DELETE /api/events/:id/attendees/:userId`：发布者移除某个参与人，摘掉那条关系，回 `{ ok: true }`；行本来就不存在也回 200（幂等）。非发布者 404
- `POST /api/events/:id/share`：发布者取分享链接，200 回 `{ path: 'i/<token>' }`（可转发到别的模块渲染成卡片）
- `GET /api/i/:token` / `POST /api/i/:token/respond`：卡片摘要与接受/拒绝（body `{ state: 'accepted' | 'declined' }`）
- `POST /api/events/:id/respond`：站内邀请的表态（邀请流程里没有分享令牌）
- `GET /api/invites`：我收到的待处理邀请
- `POST /api/feed-token`：生成订阅链接，200 回 `{ feedPath }`；`DELETE /api/feed-token` 撤销；`GET /api/feed/:token.ics` 输出**我自己的日历**（被删/被替换/被取消的条目写 `STATUS:CANCELLED`，第三方日历据此划掉）。数据库只存令牌哈希。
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
> 升级到 0.5.0 必须清库重建：本版换了全新 schema，历史迁移文件已原地改写（0001 删了变更流表、补了分享令牌列），已应用过旧迁移的库不会重跑，会缺列报错。组件未正式使用，直接删掉旧库（或 PG 里的专属 schema）让模块重跑迁移即可。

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
- 订阅链接即凭证：拿到链接即拥有**该用户自己的日历**（我发布的 + 我接受的）读权限，请勿外传；泄露后在页面上「撤销订阅」换新链接，旧链接立即失效。
- 邀请目前只落在日历内（「收到邀请」列表 + 半透明待同意条目）：平台通知中心还没有「模块 → core」的投递口，等那条契约落地再挂。
- 分享链接是给「别的模块渲染成卡片」用的：摘要接口 `GET /api/i/:token` 需要登录态，转发到公开频道时别人点开要有平台登录。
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
平台申请的权限词，日程、邀请关系、订阅令牌全在模块自己的库里。
