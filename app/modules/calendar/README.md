# @unself/calendar

日历与日程管理模块。同一份业务代码支持 Cloudflare Worker，以及通过 Workbench 反连接入的 Node/Docker 本地运行方式。日程写入模块专属 SQL 数据库，不调用 Core `module-api/storage` 或 `module_kv`。

## 本地运行

Node 22+、pnpm 和依赖已安装时，在仓库根目录执行：

```powershell
npm run dev --prefix app/modules/calendar
```

启动不要求 `.env` 或 Core 在线。宿主监听 `127.0.0.1:8790`，健康检查可访问 `http://127.0.0.1:8790/api/health`。本地数据库自动迁移，默认写到用户目录下的 `.unself/modules/calendar.sqlite`；可用 `UNSELF_MODULE_DB_PATH` 覆盖。配好 `UNSELF_CORE_URL` 和 `UNSELF_MODULE_KEY` 后会额外连接 Workbench；`MODULE_ID` 未设置时本地默认为 `calendar`，部署由装配器注入实例 id。

## Docker

```bash
pnpm --filter @unself/calendar pack --pack-destination app/modules/calendar
docker compose -f app/modules/calendar/compose.yml up --build
```

Dockerfile 安装刚生成的包并运行同一 Node 入口。数据库文件路径应通过 `UNSELF_MODULE_DB_PATH` 映射到持久化卷。

## 验证

```bash
npm run typecheck --prefix app/modules/calendar
npm run build --prefix app/modules/calendar
npm run start --prefix app/modules/calendar
```

`npm run start` 需要先构建。页面只在首次打开、点击“刷新日程”或用户保存日程时请求数据；没有定时轮询。其他成员的更改由用户手动刷新后读取。
