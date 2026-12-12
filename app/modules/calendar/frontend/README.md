# Calendar 前端

日历模块页：月视图 / 周视图 / 日期范围列表，加关键词过滤、点开详情与 iCal 订阅。数据全部走模块后端的真接口，没有假数据兜底。

## 启动

```bash
cd app/modules/calendar/frontend
npx vite --port 5175 --strictPort
```

浏览器打开 <http://localhost:5175/>。

类型检查：

```bash
./node_modules/.bin/vue-tsc --noEmit
```

## 假壳页

<http://localhost:5175/dev-shim.html>

模拟 Unself 工作台给模块发 token（SDK 握手），左边是握手日志，右边 iframe 装着模块页。窄屏预览加 `?w=375`。

页面启动先走 SDK 握手拿 token，所以本机直开 `/` 会停在「正在连接平台」——要么走这个假壳，要么走真工作台。假壳默认下发的是假 token（后端验签不过，真接口请求回 401），要联调真接口得先跑 `node scripts/dev-token.mjs`，用脚本打出来的带 `?token=` 的地址打开。

## 环境变量

在 `frontend/` 下建 `.env.local`（不入库）：

- `VITE_API_BASE` 默认空串表示跟当前页面同源；`/m/calendar` 前缀由宿主剥掉，不要写死 `localhost:8788`。

时间按浏览器本地时区查询与展示，跨时区的日程在详情里按日程自己的时区标注。
