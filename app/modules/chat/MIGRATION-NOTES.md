<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# modules/chat worker 搬运说明（M2 · issue #216）

## 上游与基准

- 上游：aozorae/Edgechat（v2.7.0，GPL-3.0-only）
- 搬运基准（钉死）：commit `29978c221ee3ae641ce0b9b97851656c00714a5d`（`29978c2 feat: support private groups in Telegram bridge`）
- 搬运方式：`cp` 逐字节复制，不手抄；除文件头追加两行出处注释外，搬入文件只在下文「接线点删除」所列位置做最小删除，其余内容与上游逐字节一致（已用 diff 逐文件验证）
- 每个搬入源码文件头部统一为：
  - `// SPDX-License-Identifier: GPL-3.0-only`
  - `// Source: aozorae/Edgechat@29978c2… <上游原相对路径>（GPL-3.0-only，裁剪版）`
- 上游源文件原有内容（含版权/许可声明）一律原样保留

## 保留清单（整文件搬运，共 59 个文件）

- `worker/src/api/`（9）：channels.js contacts.ts dm.js maintenance.ts messages.js upload.js user-blocks.ts user-profile.ts v1.js
- `worker/src/data/`（14）：channels.js channel-deletion.ts dm-provisioning.js dm-queries.js general-channel.js mentions.js messages.js pins.js replies.js site-settings.js unread.js uploaded-files.js user-blocks.ts users.js
- `worker/src/do/`（3）：ChannelRoom.js Scheduler.js UserInbox.js
- `worker/src/maintenance/`（3）：do-health.ts schema-contract.ts system-check.ts
- `worker/src/` 顶层（23）：attachment-metadata.js auth.js avatar-policy.js do-bridge.js encryption.js errors.js external-message-submission.js gc.js index.js message-deletion.js message-pinning.js message-submission.js middleware.js mobile-session.js realtime-tickets.js room-access.js session.js site-icon.js storage-statistics.js unread-projection.js user-status.js utils.js verified-identity.js
- `worker/src/` 测试（5）：auth.test.js user-status.test.js encryption.test.js message-encryption.test.js attachment-encryption-route.test.js
- `shared/`（2）：group-channel.ts user-profile.ts（从上游仓库根复制；worker 内 `../../shared/` 相对引用在 app/modules/chat/ 下解析为 `app/modules/chat/shared/`，与上游布局一致）

## 裁剪清单（整文件不搬）

- `src/integrations/telegram/` 全部（bridge.js avatar.js client.js parser.js 等）
- `src/api/telegram.js`、`src/api/admin.js`
- `src/data/telegram.js`、`src/data/registration-invites.js`
- `worker/migrations/` 整目录（上游 worker/migrations/ 23 个 migration 文件不搬，schema 由 `worker/schema-baseline.sql` 承载，见下；上游全量迁移清单共 24 个，含 1 个已退役迁移，其中 2 个为 Telegram 迁移）
- `worker/src/generated/schema-manifest.json`（上游由 `npm run schema:generate` 生成的维护自检清单；生成器依赖 sql.js 与 migration 校验和清单，均不在搬运范围。上游 `maintenance/system-check.ts` 引用该文件，但本裁剪已不再挂载维护路由，运行时图不包含该模块）
- `worker/repairs/`（上游运维修复脚本，不在保留清单，未搬）
- `worker/schema.sql` 原件不搬（被 schema-baseline.sql 取代）

## 接线点删除（逐条，对应任务 B–H）

1. **B · index.js**：
   - 删 import：`createUserWithRegistrationInvite`/`getAvailableRegistrationInvite`（data/registration-invites.js）、`registerAdminRoutes`（api/admin.js）、`registerMaintenanceRoutes`（api/maintenance.ts）、`registerTelegramAdminRoutes`/`registerTelegramPublicRoutes`（api/telegram.js）
   - 删调用：`registerTelegramPublicRoutes(app)`、`registerAdminRoutes(app)`、`registerMaintenanceRoutes(app)`、`registerTelegramAdminRoutes(app)`
   - 删路由块：`/api/register-links/:token` 与 `/api/register-links/:token/register` 两个 handler
   - 保留：`/api/auth/login`、authMiddleware、`/api/auth/session|logout|change-password`、`/api/site`、`/api/users`、`/api/bootstrap`、DO 导出（ChannelRoom/Scheduler/UserInbox）、`scheduled` handler、全部消息/频道/DM/上传/联系人/屏蔽/资料路由
   - `adminMiddleware` import 与 `app.use('/api/admin/*', adminMiddleware)` 保留（middleware.js 骨架不动；admin 路由已无挂载，该中间件不可达但 import 不悬空，#217 认证面将复用）
2. **C · do/ChannelRoom.js**：删 `forwardEdgeChatMessageToTelegram` 的 import 与 `runMessageProjections` 里的调用；`Promise.all([...])` 简化为直接 `waitUntil(projectUnreadMessage(...))`，行为等价（剩唯一 projection）
3. **D · data/messages.js**：`mapReplySender`、`mapMessage` 两处 `isTelegramExternal ? ... : ...` 简化为非 Telegram 分支（`external_sender_avatar_url || ""`），删 `isTelegramExternal` 局部变量；其余逻辑不动
4. **E · api/v1.js**：不动（mobile-session 认证面，归 #217 评估）
5. **F · storage-statistics.js**：删 `normalizedKey.startsWith("telegram/")` 分支（原返回 `system:telegram`），其余保留
6. **G · data/channel-deletion.ts**：注释措辞「置顶、同步事件和 Telegram 映射由外键级联」→「置顶、同步事件由外键级联」（纯注释，业务零变化）
7. **H · data/unread.js**：注释「计数语义与 Telegram 一致」→「与外部桥接一致」（纯注释，业务零变化）
8. **H · attachment-encryption-route.test.js**：删除末尾 telegram 附件下载测试块（objectKey `telegram/…`，验证的是已裁桥的下载路径）

## schema 归并

- `worker/schema-baseline.sql` = 上游 `worker/schema.sql` 终态 + 22 个非 Telegram migration 归并，基准 `29978c2`
- 相对上游 schema.sql 的差异仅两处：删 `telegram_bridge_config`、`telegram_mappings` 两表；删 `idx_telegram_mappings_channel` 索引
- 实测（node:sqlite 全量 exec 通过）：16 表、24 索引、16 触发器；种子含 `site_settings`（site_name=Edgechat、site_icon_url=''）与 general 频道种子触发器
- **为何不做升级链**：unself 无存量 Edgechat 实例，首次建库直接落基线；上游 `migrations/` 23 个文件不搬运，历史演进在上游仓库按 commit 可追溯。migration 目录不搬意味着不存在「已应用迁移文件」记账问题

## 已知裁剪影响

- **admin 面整体下线**：`registerAdminRoutes` 未挂载；但 DM/频道 API 内部的 `/api/admin/dms`、`/api/admin/channels*` 端点函数仍留在原文件（只删不改红线，路由不挂载即不可达）
- **typecheck 集成遗留**：worker 的 .ts 文件（contacts/user-blocks/user-profile/channel-deletion 等）为上游原样，在仓库 tsconfig 下会报类型错误；`test/*.ts`（并行 worker B 面）对 index 默认导出的调用假设与上游 `export default { fetch, scheduled }` 形状不一致。两者均不在本任务边界内，需 worker B/后续 issue 处理
- **storage-statistics.js 暂无调用方**：上游仅 `api/admin.js` 引用它（admin 存储统计入口已裁）；文件保留，供后续 upload 统计复用
- **maintenance API 不再暴露**：`registerMaintenanceRoutes` 调用删除（原挂 `/api/admin/maintenance`）；`maintenance/` 三个模块保留（do-health 仍被 ChannelRoom.js 引用，system-check/schema-contract 供后续复用）
- **注册邀请**：入口路由与数据层文件已裁；`registration_invites`/`registration_invite_uses` 表仍在基线 schema（保留上游终态结构，不裁业务表）
- **external 消息通路保留**：`external-message-submission.js` 与 ChannelRoom 的 `receiveExternalMessage` 是 verified internal 协议面（上游唯一生产方是 Telegram webhook），原样保留，归 #217 评估
- **消息外链头像**：external 发送者 avatarUrl 一律取 `external_sender_avatar_url`（`/api/integrations/telegram/avatar/…` 代理路径已随桥裁掉）
- **存储归类行为差异**：`telegram/` 前缀对象不再归 `system:telegram`，会落入 `system:unknown`（无存量数据，仅统计归类语义变化）

## #217 认证适配（unself 集成层）

### 本地认证面裁剪（对上游 worker 的删除清单）

- `index.js`：删 `POST /api/auth/login`、`GET /api/auth/session`、`POST /api/auth/logout`、`POST /api/auth/change-password` 四个路由块及 createSession/putSession/deleteSession/hashPassword/verifyPassword/updateCurrentDeviceSessionVersion/isUserDisabled/getUserByUsername 等 import；增 `GET /api/me`（返回内部数字 id + `core:<sub>` 用户名 + display_name）
- `api/v1.js`：删 `POST /api/v1/auth/login|refresh|logout`（移动端设备会话）与 `POST /api/v1/realtime/tickets`、`GET /api/v1/realtime/ws`（票券 WS 通道）；房间 sync/messages/read/uploads/legacy 代理全保留。JWT 直连 `GET /api/ws/:kind/:id`（`?token=`）取代票券
- **整文件删除（上游件删除，记录在案）**：`worker/src/mobile-session.js`（移动设备会话/刷新令牌）、`worker/src/realtime-tickets.js`（一次性 WS 票券）——两者唯一生产方就是上列被裁端点
- 上游残件保留：`auth.js`（密码哈希/会话 KV 读写）、`session.js`（validateSession）——调用点已全部裁撤，文件不动（上游件只删不改红线；测试工厂 createSeedUser 仍引用 hashPassword）。`SESSIONS` KV 绑定与两者仍留在 wrangler.jsonc（避免动部署装配面；后续清理归装配侧）

### 验签接线（core → chat）

- `worker/src/core-auth.js`（新增，unself 集成层）：`verifyAccessToken(env, token)` → `{ok, claims}|{ok:false,status,message}`。复用 `@unself/sdk` 的 `verifyModuleToken`（jose createLocalJWKSet + jwtVerify(audience) + contracts 解析，**不手搓**）；aud 从 `env.MODULE_ID` 读（实例 id，契约 modules.md §8：CF 装配态由 provisioner vars 注入、反连态由 sdk/host 握手下发，缺失 503 不回退默认值）；`CORE_JWKS_JSON` 空 → 503 `'jwks not provisioned'`（与 hello 口径一致）；任何验签失败 → 401 人话 `'请先登录'`（不回显 jose 细节）；`CORE_ISSUER` 非空时额外校验 iss（可选）
- token 形状（签发侧源码已核，基线 2ab19ef）：`app/workbench/src/token.ts` issueModuleToken——ES256 + kid（RFC7638 指纹），claims `iss='unself-core'` / `sub=<core users.id>` / `aud=<模块id>` / `iat` / `exp=iat+600`，JWKS 经 `GET /.well-known/jwks.json`。部署装配期由 deploy steps 注入 vars `CORE_JWKS_JSON`（wrangler.jsonc 已声明空默认值）

### JIT 建档

- `worker/src/jit-users.js`（新增）：`coreUsername = 'core:' + sub`（users.username UNIQUE 冲突即幂等锚点，与本地注册命名空间天然隔离）→ INSERT OR IGNORE + core_identities 映射行 → 反查 users 行；display_name 仅空行时回填 claims.name（不逐请求 UPDATE）；停用复查（is_disabled/disabled_until/deleted_at）→ 401 `'账号已停用'`
- `schema-baseline.sql` 尾部 #217 增补 `core_identities(issuer, sub, user_id UNIQUE)` 表（决策 #12 issuer+sub 映射的显式落库）；general 入席由既有 `add_new_user_to_general` 触发器兜底

### WS token 续期协议（决策 #51 定案 C + 按消息重验）

- socket meta 不再存 token 字符串：`{principal:{userId,isAdmin,claims}, room}`，claims 随 serializeAttachment 持久化（JSON 可序列化）
- 建连：verified 内部通道优先（HTTP 面 middleware 已验签+JIT，头带内部数字 id，行为不变）；否则 `?token=` JWT → verify → jit → authorizeRoom → 101
- 续期帧：客户端发 `{type:'token_refresh', token:<新token>}` → DO 当场验签+JIT+房间授权 → 原子换绑（connections+serializeAttachment）→ ack `{protocolVersion:1,type:'token_refreshed'}`；任一步失败 → `closeUnauthorizedSocket`（1008 'Unauthorized'）。**允许旧绑定已过期时刷新**（这正是续期场景）
- 按消息重验：每条业务帧先 `revalidateConnection`——claims.exp ≥ now + jit 停用复查 + authorizeRoom；任一不过 → 1008。上游「按消息重验 → policy violation 关闭」骨架原样保留，只把「验会话」换成「验 JWT 绑定」
- 定案理由：零附加有效窗口（宽限/双 token 都让旧 token 多活一段，与「短时效是主要吊销手段」冲突）；SDK onToken 钩子现成，协议只加一种控制帧。live 前端接线归 #225 后续波次

### 测试/脚本

- `test/chat-core-auth.test.ts`：正例（验签→JIT→API）+ 负例族（无 token/乱串/错签/错 aud/过期 → 401；缺 JWKS → 503）+ JIT 幂等/停用；真 ES256 keypair 手法抄 `app/modules/hello/test/hello.test.ts`
- `test/chat-ws-renewal.test.ts`：建连 101/ready/meta、token_refresh 换绑不断连、无效 refresh 1008、停用/过期下一帧 1008；`test/ws-stub.ts` 提供 WebSocketPair/Response(101) 最小运行时垫片（替运行时面，业务全走真类）
- `test/chat-messages.test.ts`：login() 助手换成 jose mint token（断言不变，username 变为 `core:<sub>` 形状）
- `scripts/mint-token.mjs`：dev 自测签发（生成/复用 keypair → 打印 CORE_JWKS_JSON 与 10 分钟 token），替代被裁的本地 dev 登录入口；keypair 缓存 `.mint-token-keys.json` 已 gitignore，dev-only 不进 worker bundle
- `package.json`：dependencies 增 `@unself/sdk: workspace:*`；devDependencies 增 `jose: ^6.1.0`（测试/脚本签名用）；仓库根 pnpm-lock.yaml 被动更新（#218 cd0051a 同款，PR 明示）

## 验收 grep 约定（自检 1）
`grep -rni "telegram|capacitor" app/modules/chat/` 的预期命中仅限三类说明性文字，无业务代码命中：
1. 本文件（MIGRATION-NOTES.md）：搬运/裁剪记录本身必然提及被裁对象
2. `worker/schema-baseline.sql` 头两行出处注释：说明基线相对上游删了哪些表
3. `test/chat-schema.test.ts`（并行 worker B 职责面）：该测试断言 telegram 残留表不存在，属验收断言而非桥实现

除此之外的 `worker/src/**`、`worker/schema-baseline.sql` 结构体、`shared/**` 中 telegram/capacitor 零命中。

## 逐字节验证

- 58 个未改文件：剥去 2 行文件头后与上游对应文件 `diff` 全部为空
- 6 个接线改动文件（index.js、ChannelRoom.js、messages.js、storage-statistics.js、channel-deletion.ts、unread.js）+ attachment-encryption-route.test.js：diff 仅含上表所列删除

## #220 已读回执（unself 集成层）

- **schema-baseline.sql** 尾部 #220 增补：`read_receipts(message_id, user_id, read_at)`，主键(message_id,user_id)=幂等锚点，`messages ON DELETE CASCADE`；与 `message_reads` 频道级游标并存不互改。chat 无升级链包袱（#216 定案），基线直改
- **worker/src/data/read-receipts.js**（新增）：recordReadReceipts（INSERT OR IGNORE + 批内去重 + 跨房消息过滤，回新增行 diff）/ listReadReceipts（每页一条 IN 查询不 N+1）/ countReachableRecipients（listRoomMemberIds 口径：成员∧未删∧active）
- **worker/src/api/messages.js**：POST /api/messages/read 扩展批量 `{kind, roomId, messageIds[]}`（≤200 413、批内去重、幂等；未入房 403；留旧 messageId 单值兼容）；DO 是唯一写者（落行+diff+广播），DO 不可达降级本地直写；GET /api/messages 每条消息富化 `readReceipts{count, readBy[], total}`——**分母=可达收件人（发件人恒已读不计）**（决策 #52）
- **worker/src/do-bridge.js / do/ChannelRoom.js**：内部路由 POST /receipts（verified internal，同 /client-action 形状）+ GET /receipts/snapshot（最新30条聚合兜底，json_object 键 userId/readAt 与前端帧同形）；实际新增>0 才聚合广播 `{protocolVersion:1, type:'read_receipts', messageId(批内最大), userId, readAt, messageIds[]}`；上游广播机制零改动（回执事件=新增）
- **前端**（自研件，非上游）：MessageBubble 回执标签（DM=已读✓✓/群聊=已读 n/m）、ReadReceipts 名单浮层（Teleport+Esc/遮罩/钮关闭）、chat-store readReceipts 真值+read_receipts 帧合并+recordVisibleRead 可见性上报（IntersectionObserver 批量）、session onTokenRenewed → store.refreshSocketToken（WS 控制帧换绑，决策 #51——**#225 遗留 live 接线在本 issue 补验**）
- **测试**：worker `test/chat-read-receipts.test.ts`（11 用例：上报/幂等零事件/403/413/口径/跨房/DO 帧形+兜底快照）；frontend `test/read-receipts.test.ts`（15 用例：标签/浮层/帧幂等/上报去重/live api 契约/续期接线）；红灯证据 M1–M5 见 /tmp/tasks/evidence-220-worker.md（M1/M3 亦录 PR 描述）

## fork 接管与基准纪律（#310，2026-09-30 口径确认）

**停止跟随上游，事实接管当前 fork。** 依据 issue #310 开放问题 4 拍板：上游 aozorae/Edgechat 活跃度不足以抵消跟它的成本，且本模块已裁剪 Telegram 桥、调整认证面与目录布局——diff 已无法自动合并。

- **基准点（钉死不变）**：上游 `aozorae/Edgechat@29978c221ee3ae641ce0b9b97851656c00714a5d`（v2.7.0，GPL-3.0-only），出处登记见 `third_party/components.yaml`。
- **同步策略**：默认不跟上游；上游出现值得移植的安全修复时**人工 port**（逐条评估 + 走本仓门禁），不做 merge/rebase，不新建 GitHub fork 关系（沿用决策 #50）。
- **现状更正（#248 后）**：chat schema 已从搬运期的 `worker/schema-baseline.sql` 迁入标准迁移链 `migrations/chat/0001_baseline.sql`，按 `unself_migrations_chat` 独立记账重放；上文提及 `worker/schema-baseline.sql` 的段落是 #216 搬运时点记录，该文件已不存在，以本节为准。
- **两值收敛（#347 U5）**：shared 落点已废除——`migrations/chat-shared/` 与 `tablesShared` 申报、`DB_TABLE_PREFIX` 注入全部下架，chat 恒为 core（核心代管，专属库分表隔离）。下文 shared 段落为 #310 时点记录，仅存档。

## shared 落点与 FILES 统一来源（#310 实现；shared 面 #347 U5 已废，存档）

### 新增文件（均为 unself 集成层，非上游件）

- `migrations/chat-shared/0001_baseline.sql`：由 `migrations/chat/0001_baseline.sql` 机械派生，18 张表名 + 全部 `REFERENCES` + 索引/触发器名统一 `chat_` 前缀（共享库防跨模块重名），逐条幂等。**dedicated 基线原文件不动**——存量 dedicated 实例按文件名记账，升级后仍读原（不带前缀的）数据。
- `worker/src/db-tables.js`：`applyTablePrefix(db, prefix)` —— D1 绑定边界的表名映射（引号感知整词替换，跳过单引号字面量）。**上游 SQL 文件零改动**，保 fork 逐字节一致。
- `worker/src/files-s3.js`：`createS3Files(config, fetchImpl)` —— 自备 S3 的 FILES 适配器（SigV4），与 R2 绑定同形。
- `worker/src/unself-env.js`：`wrapEnv(env)` —— 单一包装点：DB 按 `DB_TABLE_PREFIX` 加前缀；FILES 三来源择一（R2 绑定 / `FILES_S3_*` / 无 → 上游判空降级）。缺参不静默回退。
- 测试：`test/chat-shared-schema.test.ts`、`test/chat-db-tables.test.ts`、`test/chat-files-s3.test.ts`、`test/chat-shared-storage.test.ts`（真 SQLite 加载 `chat_` 基线跑 bootstrap，验证读写落在前缀表）。

### 新增接线点（对上游件的最小改动）

1. **`worker/src/index.js`**：`fetch`/`scheduled` 包一层 `wrapEnv(env)`。
2. **`worker/src/do/ChannelRoom.js` / `do/Scheduler.js`**：构造器 `this.env = wrapEnv(env)`（DO 自有 env 不经 worker 入口）。DO 的存储/逻辑不变。

### 落点选择与护栏（装配侧，非本模块文件）

- 装配器 `migrationDirFor`：shared 优先 `migrations/<id>-shared/`，dedicated 恒用 `migrations/<id>/`。
- chat manifest：`accepts: [shared, dedicated]`、`preferred: dedicated`；`tables`（dedicated 逻辑名）+ `tablesShared`（shared 物理名，`chat_` 前缀）。

### 零隔离口径（重要）

shared 是**零隔离**的共享 modules 库。`chat_` 前缀与「禁跨模块外键」只是**命名空间**护栏（防表名碰撞与误引用），**不是权限隔离**——不阻止模块读写其他模块的表，不得在文案/承诺里表述为隔离能力。

## #422 平台库双跑（unself 集成层）

自托管形态的数据落点随 core 走（docs/modules.md §4.2）：core 是 PG 后端时，模块在 core 开的**专属 schema + 专属角色**里跑；core 是 sqlite 后端或没配 core 时，模块落自带 sqlite 文件。**业务代码两边同一份**——模块只写 D1，`env.DB` 由两个适配器换绑：`@unself/sdk/host/sqlite` 的 `createSqliteD1`、`@unself/sdk/host/pg` 的 `createPostgresD1`。

### 新增文件（均为 unself 集成层）

- `worker/src/sql-compat.js`（AGPL-3.0-only，自研）：双跑公共子集的收口点——`sqlNow()`（SQLite `CURRENT_TIMESTAMP` 同格式的 UTC 文本）、`sqlNowShift()`（替代 `datetime('now', '±N unit')`）、`sqlTimestampKey()` / `timestampKeySql()`（把应用侧 ISO 与 SQLite 文本归一到同一个秒精度键，替代 `datetime(col)` 比较）、`jsonIntArrayContains()`（替代 `json_each` 的文本定界写法，值侧 `CAST(CAST(? AS INTEGER) AS TEXT)` 以抹平驱动对数字的绑定差异）、`isUniqueViolation()`（SQLite `SQLITE_CONSTRAINT_*` 与 PG SQLSTATE 23505 两种报错形状）。
- `migrations/chat-pg/0001…0010`（GPL-3.0-only，派生件）：由 `migrations/chat/` 同名文件**机械派生**的 PostgreSQL 形态，出处链同上游 `worker/schema.sql`（`aozorae/Edgechat@29978c2`，GPL-3.0-only）。表 / 列 / 索引 / 触发器名逐字一致（维护自检的判据才对齐），差异只在两边写不成同一句的文法上：
  - `INTEGER PRIMARY KEY AUTOINCREMENT` → `INTEGER GENERATED BY DEFAULT AS IDENTITY`（identity 保留 SQLite ROWID 的「显式给值也允许」语义；用 `INTEGER` 而非 `bigint`，PG 驱动把 int8 读成字符串，会破坏 `Number(row.id)` 之外的直接比较）；
  - 时间默认值 `CURRENT_TIMESTAMP` → `to_char(now() AT TIME ZONE 'utc', …)`（与 `sqlNow()` 同格式，文本列上的字符串序才等于时间序）；
  - `INSERT OR IGNORE` → `INSERT … ON CONFLICT DO NOTHING`；`GLOB 'r2:*'` → `LIKE 'r2:%'`；
  - 触发器 `BEGIN … RAISE(ABORT, …) END` → PL/pgSQL 函数 + `CREATE TRIGGER`；`json_each(x)` → `jsonb_array_elements_text(x::jsonb)`；
  - `PRAGMA foreign_keys = ON` 不写（PG 外键恒生效）。
- `test/chat-sql-dual-run.test.ts`（AGPL-3.0-only，自研）：把上面每个替换写法与旧写法钉成等价的形状断言（时间戳格式/序、`json_each` 对拍、`datetime()` 对拍、`ON CONFLICT DO NOTHING` 重放零行、`RETURNING` 与 `last_row_id`、唯一冲突识别、回执分批），末尾一条守卫扫描 `worker/src` 源码（去注释）禁止方言专属写法回流。

### 对上游件的最小改动（方言收敛，业务语义不变）

口径：只换引擎文法的写法，不改逻辑与返回形状。

1. **时间戳**：`CURRENT_TIMESTAMP` / `datetime('now', '±N unit')` 全部改为应用侧 `sqlNow()` / `sqlNowShift()` 绑定（`data/messages.js` softDelete、`gc.js` 各保留期截止、`data/pins.js`、`data/site-settings.js`、`data/uploaded-files.js`、`jit-users.js`）。`user-status.js` 的 `datetime(u.disabled_until) <= CURRENT_TIMESTAMP` → `timestampKeySql()` + 字面量键。
2. **`json_each` 成员判断**：`data/unread.js`、`data/channels.js`、`data/dm-queries.js` → `jsonIntArrayContains()`。
3. **SQL 侧 JSON 聚合**（`json_group_array(json_object(…))` 只有 SQLite 有）：**改应用侧组装**——`data/messages.js` 新增 `attachMentionPayloads()`（所有读路径统一调用）、`data/mentions.js` 新增 `listMentionUsers()`、`data/channels.js` 频道预览的 @token→显示名映射（`data/message-preview.js` 只同步注释口径）、`data/dm-queries.js` 的参与者名（原 `GROUP_CONCAT`）、`do/ChannelRoom.js` 的 `/receipts/snapshot`（改 IN 查询 + 应用侧分组，帧形状不变）。
4. **`INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`**：`api/channels.js`（4 处）、`data/channels.js`、`data/dm-provisioning.js`、`data/general-channel.js`（2）、`data/messages.js`、`data/read-receipts.js`、`data/user-blocks.ts`、`data/channel-deletion.ts`、`jit-users.js`（2）、`gc.js`（3）。
5. **`meta.last_row_id` → `INSERT … RETURNING id` + `.all()`**：`api/channels.js`、`data/messages.js`、`data/dm-provisioning.js`（PG 没有 `last_insert_rowid`，`meta.last_row_id` 恒 0）。
6. **`ON CONFLICT DO UPDATE` 的 `MAX(a,b)`**：`data/unread.js`（未读游标）、`gc.js`（同步事件压实水位）改成 `WHERE excluded.x > 表.x` / `CASE WHEN`——`max()` 在 PG 是聚合函数。
7. **`maintenance/schema-contract.ts`**：目录表没有公共写法，改成先探方言（`sqlite_master` 探得到 = SQLite），PG 分支走 `pg_class` / `pg_trigger` / `information_schema.columns` 且按 `current_schema()` 过滤。
8. **上游 node:test 冒烟件**（`worker/src/*.test.js`，不进 vitest 门禁，手动跑仍要绿）：`user-status.test.js` 的活跃账号断言换成新键比较；`message-encryption.test.js` 的桩补 `.all()`（`RETURNING` 路径）。

### 入口与产物（`src/main.ts` / 构建 / 许可）

- `src/main.ts`：`env.DB` 按握手信号二选一——显式 `MODULE_DB_DSN` 直接用 PG；否则先建自带 sqlite 保证本地单跑立刻可用，`connect-manifest` 兑现 `provisioned()` 后开 PG、跑 PG 迁移、把门面换绑过去（`UNSELF_PROVISION_TIMEOUT_MS` 缺省 10s，超时按 sqlite 单跑）。包根 `manifest.json` 会随入口上报（DSN 只随这次往返下发）。迁移账本仍然是 `<模块>_migrations` 按文件名，两套目录各自独立记账。
- `scripts/build.mjs`：`pg` 加进 `external`（与 `ws` 同理：bundle 进 ESM 会把 CJS 内建 `require` 一起裹进来）；`licenses/pg-LICENSE` 随包分发，`licenses/NOTICE` 补条目；`package.json` 依赖补 `pg`。
- 未改动：`migrations/chat/*`（SQLite 形态，装配器与既有实例按文件名记账的那一套原样）、业务 SQL 的返回值形状、前端契约。
