# calendar 模块

日历模块，本期做「编辑日程」：读取一条日程、按版本号乐观锁改字段、通过变更流提示他人改动。

## 目录

- `src/`：worker 入口、认证、路由、事件读写与校验
- `frontend/`：Vue 前端，含 409 对比横幅与操作触发式变更提示
- `test/`：真 SQLite 跑真迁移的路由级集成测试
- `migrations/calendar/`：D1 迁移
- `scripts/build.mjs`：打包、校验 manifest

## 接口

- `PATCH /api/events/:id`：改字段，必带 `baseVersion`（提交时的基准版本，与删除侧同名）；200 回 `{ event, version }`，409 回 `{ error: version_conflict, event, version, actorName }`
- `GET /api/events/:id`：读详情，软删一律 404。归模块自有：变更流只给 eventId，撞车对比必须靠它取完整日程；后续查组若有详情接口再统一口径。
- `GET /api/events/changes?since=`：变更流，`since` 含当毫秒，cursor 只前进，单次上限 200
- `GET /api/health`、`GET /life/export`、`POST /life/purge`：平台约定接口

## 运行

```bash
pnpm --filter @unself/calendar dev
```

起 worker 跑在 8787，读模块根目录 `.dev.vars` 里的 `CORE_JWKS_JSON` 与 `CORE_ISSUER`（不配则需认证的接口一律 503）。

前端：

```bash
pnpm --filter @unself/calendar-frontend dev
```

真接口模式需在工作台或 `frontend/public/dev-shim.html` 里打开，由壳注入 token。

本地 D1 不会自动跑迁移，需先执行 `migrations/calendar/0001_events.sql` 并插入测试行。

编辑不限创建者：任何登录成员都能改，每次改动写一条变更流水（`actor_id`、`actor_name`、`from/to_version`、`changed_fields`），409 时靠最近一条流水告诉前端是谁改的。

## 校验与产物

```bash
pnpm --filter @unself/calendar typecheck
pnpm --filter @unself/calendar test
node scripts/build.mjs
```

## 部署变量

装容器注入 `MODULE_ID`（实例 id，也是 token 的 aud）、`CORE_JWKS_JSON`、可选 `CORE_ISSUER`；不注 `MODULE_ID` 时回落 `manifest.id`，仅本地调试用。
