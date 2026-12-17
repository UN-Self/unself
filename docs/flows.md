# Unself 核心端到端链路（模块组合）

## 链路 0：部署到出实例

操作步骤见 [docs/deploy.md](deploy.md)。

```mermaid
flowchart TD
  subgraph P[平台：安装器装 core + workbench，向导第③步可勾选模块同次装到 Cloudflare（默认不勾）]
    A["npx @unself/installer（CF）或自托管拉起 workbench<br/>裸机 / Docker / k8s 皆可"]
  end
  A --> S["一次性 setup 链接 → 设管理员"]

  S --> M["模块：也是跑一个 npm 包，装在哪都行"]
  M --> Q{模块有对外可访问地址吗}

  Q -->|"有"| D["直连：浏览器 iframe 指向模块地址<br/>例：部署成 CF Worker，自带 URL"]
  Q -->|"没有"| R["反连：模块主动 WS 拨号连 core<br/>例：NAT 后的容器，配 CORE_URL 和 MODULE_KEY"]

  D -->|"保存 → 侧栏出现<br/>地址在安装时定：CF 部署选挂到哪（域名 / workers.dev），core 算出地址；已有地址的只登记"| G["侧栏出现"]
  R -->|"测试连接 → 保存"| G
```

没设管理员之前，谁拿到那条一次性链接，谁就能接管这个实例。

平台和模块各自升级。重跑安装器或重拉 workbench 容器，只动平台与同次勾选的模块；模块之后单独装、换、卸不改 core 的产物。

## 链路 1：新人入职（邀请制 + 审批双门）

入职入口保留邀请制，不做开放注册；门型与注册矩阵见 [docs/requirements.md](requirements.md) §1。

**双门**：邀请链接管「谁能填表」，审批管「谁能进门」。链接泄露最多多出一条待审批申请，真正的门在审批那儿。

```mermaid
flowchart TB
  Deploy["① 管理员部署 Unself<br/>默认内置身份，可接外部 OIDC"]
  Modules["② 装模块<br/>工作台里用 CF token 建成 Worker，或用其他方式部署模块再连上<br/>没装的不出现在侧栏"]
  Invite["③ 管理员生成邀请链接<br/>一次性 / 限期"]
  Apply["④ 新人打开链接填表<br/>内置：用户名 + 密码<br/>邮件轴开：邮箱前缀 + 个人邮箱"]
  Approve["⑤ 管理员批准<br/>桌面主入口，手机响应式同页"]

  MailOn["邮件轴开：Stalwart JMAP 开户（随机初密）<br/>后台尽力发信，失败不阻塞审批"]
  MailOff["邮件轴关：无开户动作"]
  Oidc["OIDC：成员首登<br/>JIT 建档并消费邀请记录"]

  ActivateMail["⑥ 回邀请页看三态<br/>待审批 / 已批准→设邮箱密码 / 已激活→去登录<br/>claim 原子重签，明文不落库"]
  ActivateBuiltin["⑥ 批准即激活<br/>新人直接登录（注册时的密码已入库）"]

  Workbench["⑦ 进统一工作台<br/>只看到已启用且有权限的模块"]
  External["⑧ 外部系统接入<br/>Gitea、日历走标准协议或适配器"]

  Deploy --> Modules --> Invite --> Apply --> Approve
  Approve --> MailOn
  Approve --> MailOff
  Approve --> Oidc
  MailOn --> ActivateMail
  MailOff --> ActivateBuiltin
  Oidc --> Workbench
  ActivateMail --> Workbench
  ActivateBuiltin --> Workbench
  Workbench --> External
```

跟实例相关的值（邮箱域名、发件地址、OIDC 地址）一律进部署配置，不写死。账号移除 = 摘掉 authenticate 权限位做禁用（数据保留）；真要删除见链路 6。

邮件是两根轴：`mail_stalwart`（开户）和 `mail_smtp`（发信），没有 `mail` 这一行。设置读一次 `GET /api/admin/settings`，`enabled` 必须显式 true，缺省当关；邀请状态同时返回 `mailEnabled` / `smtpEnabled`。工作邮箱前缀只跟开户轴走；个人邮箱在任一轴开启时必填——只开快发信、没开开户时前缀可不填，个人邮箱仍要填。设置页三行：OIDC、邮箱管理、通知发信。

## 链路 1b：成员自助管理应用密码

成员在个人设置「账户与安全」里管自己工作邮箱的应用密码（给第三方邮件客户端用的独立密码）。页面只认核心：`GET /api/me` 说 `mailEnabled` 才渲染区块，区块内走 `/api/me/app-password` 三端点（列表 / 创建 / 删除）。核心先查成员行有没有工作邮箱（没有 → 404），再拿 `mail_stalwart` 段装配 provisioner（没开 → 503），然后以**管理员 API key 代成员**调 Stalwart JMAP `x:AppPassword`（管理员 key 需带 `impersonate` 权限；服务器把创建者记为成员本人）。列表只回元信息；创建的明文只在这一次响应里返回，核心不落库、不进审计、不写日志，成员当场复制保存；删除立即生效，用它的客户端马上不能收发。引导页 `/app-password` 保留，是区块下方的入口。

## 链路 2：一条消息的"已读回执"（二次开发核心）

```mermaid
flowchart TB
  A["① A 在群聊发消息"]
  B["② 聊天模块广播到在线成员的 WebSocket"]
  C["③ 客户端「看到」消息时上报已读<br/>前端可见性检测触发"]
  D["④ DO 写 read_receipts<br/>（message_id × user_id）"]
  E["⑤ 广播已读变更，成员 UI 更新「已读 3/5」"]
  F["⑥ 离线成员上线后补拉历史 + 回执状态"]
  A --> B --> C --> D --> E --> F
```

频道级未读游标走 `message_reads`；逐条回执是另一张表 `read_receipts(message_id, user_id, read_at)`，两列主键。上报时同一个 DO 请求既推进游标又逐条落回执；已读名单和 `readAt` 只从 `read_receipts` 读，不按游标推导，`readAt` 是首次落库时间、重放不改写。

`已读 n/m` 的分母 = 这条消息的可达收件人：房间里未删、仍 active 的成员，去掉访客、停用的人和发件人；私聊分母为 1，已读就是 ✓✓。

上报走 HTTP `POST /api/messages/read`，一批最多 200 条、`INSERT OR IGNORE`，非本房间成员 403，不走 WS 上行。同一请求推进频道游标（只用于未读数）并逐条落 `read_receipts`。只有回执表有新行才广播一帧 `read_receipts`（带 `messageIds[]`），重复上报不产生事件。拉历史时每条消息带 `readReceipts{count, readBy[], total}`，名单来自 `read_receipts`。已连上的 socket 换 token 走控制帧 `{type:'token_refresh', token}`，验过再换绑，无效就关连接。

## 链路 2b：一条消息的转发

```mermaid
flowchart TB
  A["① 右键「转发」（单条）或「多选」勾多条<br/>底部操作条选「逐条转发 / 合并转发」"]
  B["② 弹窗选目标<br/>已加入的群组 + 联系人（openDm 解析私聊）"]
  C["③ 客户端只传 forward{mode, messageIds}<br/>POST /api/v1/rooms/:kind/:id/messages"]
  D["④ 服务端读源消息并校验<br/>存在、未删除、当前用户在该房间可读（逐房间 authorizeRoom）"]
  E1["⑤ 逐条：每条复制成一条普通消息<br/>附件沿用原 R2 key，归属按真实 owner 校验"]
  E2["⑤ 合并：源消息序列化成 forward_bundle blocks<br/>存 message_block_payloads.content_blocks"]
  F["⑥ DO 广播帧下发<br/>不做来源标注，外观与普通消息一致"]
  A --> B --> C --> D
  D --> E1 --> F
  D --> E2 --> F
```

转发逐目标走 HTTP，一个房间一次提交；幂等键由 `clientMessageId` 派生，必须透传到 DO——缺了就退化成固定派生键，第二次往同房间转发会命中幂等回显，表现为「转发不成功」。合并消息渲染 `[聊天记录] N 条消息` 摘要卡，点开浮层逐条看，条目带引用快照（作者行 + 截断原文，原文已删显示占位），与普通引用块同款但不可点。源消息撤回后转发报 `forward_source_unavailable`。

副本不带 mentions：复制时把正文里的 `@username`（`core:<sub>`）按源消息 mentions 映射重写成 `@displayName`，否则对端看到裸 `@core:xxx`。

副本行写 `source = 'forward'`（外观不标注，只给 DB / 审计看）：0009 起附件触发器的「owner = sender」「不在 pending_r2_delete」两条兜底只对这类行豁免，普通发送仍全量强制。附件真删时机（0010）：撤回/硬删入待删清单前排除仍被其他存活消息引用的 key——源消息撤回不影响副本的附件，最后一个引用消失才真删。

## 链路 3：创建会议（日历 → 邀请 → P2P 视频 → 会议记录）

```mermaid
flowchart TB
  A["① A 从消息、日历或工作台建会<br/>填时间和参会人"]
  B["② 日历模块经 CalDAV / iCalendar 建日程"]
  C1["③ 邮件能力已开：Mail Provider 发邀请"]
  C2["③ 邮件能力未开：站内通知"]
  D["④ 到点，成员点日程里的「加入会议」"]
  E["⑤ 壳向 Worker 要房间<br/>DO 建房间状态 + WebSocket 信令"]
  F["⑥ 浏览器交换 SDP / ICE<br/>优先建立 P2P 媒体连接"]
  G["⑦ Worker 只承载鉴权、房间状态和少量信令<br/>不承载音视频流量"]
  H1["⑧ 直连失败：部署者配外部 STUN / TURN"]
  H2["⑧ 要 SFU、录制或大会议：接独立服务"]
  I["⑨ 每人只转写自己的音轨<br/>普通会议走浏览器云转写，机密会议强制本地或不转写<br/>片段带房间时钟时间戳，成员可 opt-out"]
  J["⑩ 散会后只上传纯文字片段（无音频）<br/>Worker 按房间时间排序合并 → 按配置生成 AI 纪要<br/>输出到文档（经核心代调）、通知或邮件"]
  A --> B
  B --> C1
  B --> C2
  C1 --> D
  C2 --> D
  D --> E --> F --> G
  G --> H1
  G --> H2
  H1 --> I
  H2 --> I
  I --> J
```

### 会议记录与 AI 纪要

**音频存档永远不上云。** 录音只待在成员本机（可手动导出，不备份），服务器上只有派生出来的文字。

```mermaid
flowchart TB
  Pick["主持人建会时选定转写通道，成员只读声明"]
  Pick --> Normal["普通会议：浏览器实时云转写<br/>Web Speech API 等，免费，音频流瞬时过第三方"]
  Pick --> Secret["机密会议：强制完全本地<br/>量化 Whisper，WASM / WebGPU"]
  Pick --> None["机密会议：不转写"]
  Normal --> Opt["任何成员可 opt-out 自己的转写<br/>缺失即缺失"]
  Secret --> Opt
```

每人只转写自己的音轨，说话人天然清楚，不需要说话人分离模型。时间轴统一用会议 DO 的房间时钟：加入时领一次偏移，之后本地打时间戳。散会后只上传纯文字片段（10 人约 200KB），Worker 排序合并，主持人不用做手工活。

```mermaid
flowchart TB
  All["服务器上只有派生出来的文字"]
  All --> Merge["合并记录<br/>全体参会者可读，主持人独占可写"]
  All --> Clip["个人片段<br/>参会者互相可见（本人上传的原话逐字稿）"]
  All --> Summary["AI 纪要<br/>经 SDK ai.complete() 生成，归会议模块"]
```

文档联动：文档模块启用着的话，纪要经核心代调写进文档（act claim 标着「会议代 Alice 创建」），参会成员天然拿到读权限、主持人拿到写权限（记进核心通用 ACL，见 [architecture.md](architecture.md) 跨模块协作三原语）；没启用就留在会议模块里。禁用或离职的权限回收即时生效。

转写与 AI 处理在会前明确提示；管理员可按实例策略关掉云转写。

## 模块怎么拿到资源

落点由部署环境推出：模块连上 core 后，平台库、文件桶和通知的可用面取决于 core 跑在哪（见 [modules.md](modules.md) §4.2 矩阵）。模块自己的库、桶和外部服务写在自己的 env 里，core 不代管也不初始化。

```mermaid
flowchart TB
  Connect["模块启动，用 env 里的 key 向 core 校验并连上"]
  Connect --> Platform["平台化资源：随部署环境推出<br/>（CF 专属 D1 / 自托管专属 schema、对象桶、通知）"]
  Connect -.-> Self["模块自带：库 / 桶 / 外部服务<br/>连接写在自己的 env 里，core 不碰"]
  Platform --> Ref["业务数据只存对象引用<br/>文件和附件同上"]
  Self --> Ref
```

## 链路 5：Gitea 联动（通知内部化）

```mermaid
flowchart TB
  A["① Gitea / GitHub / GitLab 发 Webhook"]
  B["② Git 适配器验签并转成统一事件"]
  C1["③ 聊天模块启用：发到 Git 动态频道"]
  C2["④ 邮件能力启用：发邮件通知"]
  D["⑤ 都没启用：写审计日志或丢弃<br/>不依赖某个固定邮局"]
  A --> B
  B --> C1
  B --> C2
  B --> D
```

## 链路 6：离职处理

```mermaid
flowchart TB
  A["① 管理员在管理页停用成员"]
  B["② 本地状态落库生效：核心立即撤销该成员的模块访问权"]
  C["③ 模块收到停用事件，清理会话"]
  D["④ 与②并行：配了邮箱开户且成员有 email 时尝试停用邮箱<br/>邮件失败不回滚成员状态，成员列表标「邮件未成功」，管理员去邮局后台处理"]
  E["⑤ 可选：按团队策略归档成员数据<br/>模块专属库或平台对象桶，或模块自己 env 里的存储"]
  A --> B --> C
  B --> E
  A --> D
```

② 与 ④ 由同一次点击同时发出、互不等待：本地状态一落库接口就响应（成员此刻已无法登录），管理员不用等邮件服务器返回（超时上限 10s）。邮箱结果在后台回填到成员行的 `mail_status`：请求未回时为 `pending`，成员列表显示「邮箱处理中」；回填后为 `ok`（邮箱已停用/已启用）或 `failed`（「邮件未成功」），刷新列表即可见。本地状态不依赖邮箱结果，失败不重试、不对账。
