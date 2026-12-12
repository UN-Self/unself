// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from 'hono';
import { instanceIdFrom, type AppEnv } from './auth';
import { exportData, purgeData } from './life';
import { listChanges } from './routes/changes';
import { createEvent, deleteEvent, getEvent, patchEvent } from './routes/events';
import { listEvents } from './routes/event-query';
import { createFeedToken, deleteFeedToken, getFeed } from './routes/feed';
import { getInvite, inviteToEvent, listInvites, respondToInvite, respondToInvitedEvent, shareEvent } from './routes/shares';

/** 模块入口：只挂载路由与生命周期端点，业务实现放各自文件，避免多人改同一处。 */

const app = new Hono<AppEnv>();

/** 装配器把专属库绑成 <实例 id>_DB，本地与测试绑 DB，这里统一成 DB。 */
app.use('*', async (c, next) => {
  // 换绑仅在实例 id 已注入时进行；页面路由不依赖实例 id，API 的 fail-closed 由 requireAuth 把守。
  const id = instanceIdFrom(c.env);
  const key = id ? `${id.toUpperCase().replaceAll('-', '_')}_DB` : null;
  const alt = key ? (c.env as unknown as Record<string, D1Database | undefined>)[key] : undefined;
  if (c.env && !c.env.DB && alt) c.env.DB = alt;
  await next();
});

app.get('/api/health', (c) => c.json({ ok: true, service: 'module-calendar' }));

/** 顺序要紧：/changes 必须先于 /:id 注册，否则 changes 会被当成一个 id。 */
app.get('/api/events/changes', listChanges);
app.get('/api/events', listEvents);
app.post('/api/events', createEvent);
app.get('/api/events/:id', getEvent);
app.patch('/api/events/:id', patchEvent);
app.delete('/api/events/:id', deleteEvent);
// 邀请与订阅（0.5.0）：分享链接里的令牌走 /api/i/:token，卡片靠它渲染
app.post('/api/events/:id/invite', inviteToEvent);
app.post('/api/events/:id/share', shareEvent);
app.post('/api/events/:id/respond', respondToInvitedEvent);
app.get('/api/invites', listInvites);
app.get('/api/i/:token', getInvite);
app.post('/api/i/:token/respond', respondToInvite);
// feed 挂 /api/ 下：装配态 wrapper 把非 /api/ 的 GET 交给静态资产层，/feed/… 会被吞（见 routes/feed.ts）
app.post('/api/feed-token', createFeedToken);
app.delete('/api/feed-token', deleteFeedToken);
app.get('/api/feed/:filename', getFeed);

app.get('/life/export', exportData);
app.post('/life/purge', purgeData);

/** 模块页：只用 --unself-* 令牌不写死颜色，请求走相对路径。 */
app.get('/', (c) => {
  return c.html(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>团队日历</title>
  <style>
    * { box-sizing: border-box; }
    body { margin:0; font:var(--unself-font-size-base)/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;
           color:var(--unself-color-text); background:var(--unself-color-bg); }
    main { display:flex; min-height:100vh; align-items:center; justify-content:center; padding:var(--unself-space-4); }
    .card { display:flex; flex-direction:column; gap:var(--unself-space-3); max-width:32rem;
            padding:var(--unself-space-6); border:1px solid var(--unself-color-border); border-radius:var(--unself-radius-lg); }
    .title { font-size:var(--unself-font-size-lg); font-weight:600; }
    .desc { font-size:var(--unself-font-size-sm); color:var(--unself-color-text-secondary); }
    .status { font-size:var(--unself-font-size-sm); font-variant-numeric:tabular-nums; }
  </style>
</head>
<body>
  <main>
    <div class="card">
      <span class="title">团队日历</span>
      <span class="desc">编辑已有日程：标题、时间、时区、地点、全天、状态。两人同时改只有一个成功。</span>
      <span class="status" id="status">检查服务中…</span>
    </div>
  </main>
  <script type="module">
    const el = document.getElementById('status');
    try {
      const res = await fetch('api/health');
      const body = await res.json();
      el.textContent = res.ok && body.ok ? '服务正常' : '服务异常';
    } catch {
      el.textContent = '服务不可达';
    }
  </script>
</body>
</html>`);
});

export default app;
