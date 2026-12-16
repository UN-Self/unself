# Unself 架构与契约



## 可插拔架构图（技术视图）

```mermaid
flowchart TB
  subgraph Workbench["workbench"]
    direction LR
    Shell["UI Shell"]
    subgraph Core["core"]
      CoreSvc["DB<br/>R2 / S3<br/>KV<br/>Notify"]
    end
    Sdk["SDK"]
  end

  subgraph Module["Module"]
    direction TB
    Ui["UI"]
    Feature["feature function"]
    Connector["connector"]
  end

  subgraph Self["self-hosted"]
    direction LR
    SelfDb["D1 / Sqlite / PG"]
    SelfS3["R2 / S3"]
    SelfKv["KV"]
  end

  ManagedDb["D1 / Sqlite / PG"]
  ManagedS3["R2 / S3"]
  ManagedKv["KV"]

  Ui <-->|"connect / websocket"| Shell
  Shell --> Core
  Ui --> Feature
  Feature --> Connector
  Connector -.-> Sdk
  Sdk --> CoreSvc
  Sdk -.-> Self
  ManagedDb --> CoreSvc
  ManagedS3 --> CoreSvc
  ManagedKv --> CoreSvc
```

- 文件：可选 R2（CF）/ S3 兼容（自备桶 / MinIO）/ 本地目录（单机默认）
- 部署双路径（#101，2026-10-18）：云路径 = 安装器向导（第③步可勾选模块同次装到 Cloudflare，默认不勾，见各步定义）；自托管路径 = 自己拉起 workbench（裸机 / Docker / K8s 皆可），壳内 URL 接入（#102），安装器非必须


### 装载器与壳模块边界

模块契约（字段、权限、身份、token）以 [docs/modules.md](modules.md) 为准。

**装载器**：默认 iframe，所有模块一视同仁。契约的原话是“iframe 是默认装载器”，不是“模块必须是 iframe”；将来某个模块要原生体验，可以单独提进壳，契约不动。


### 单域名路径路由

模块一律同域路径挂载，各自仍是独立 Worker/服务，按路径路由：

```text
team.example.com
├─ /            → Shell + Core API
├─ /m/chat/*    → 聊天模块（独立 Worker，没装就不出现）
├─ /m/meet/*    → 会议信令（独立 Worker + DO，仅在启用时部署）
└─ /m/<其他>/*  → 其余第一方模块
```

**安全模型**：靠 aud 锁定 + 10 分钟短时 token + 模块后端验签。模块后端认 Bearer，直接忽略 Cookie。

**卫生规则**（由 SDK 自动处理）：路径前缀 `/m/<模块id>/`；存储键前缀 `unself.<模块id>.*`；同源也禁止直接互摸 DOM/存储，一律走 postMessage 契约。


### 数据归属与存储

规则：**模块业务数据归模块；平台基础设施归核心。数据落点由部署环境推出**（详见 [modules.md](modules.md) §4.2；跨环境混搭不承诺，存储面不跨环境）。

| 资源 | 落点与归属 |
|---|---|
| core 状态 | 单独的 `CORE_DB`：用户、角色、模块注册表、会话、审计、setup token |
| 模块业务表（CF） | 模块专属 D1 库（`unself-<id>`），绑定 `<ID>_DB`；表前缀 = 模块 id，迁移在专属库内独立记账 |
| 平台键值（Core API `storage`） | modules 共享库的 `module_kv`，按 `module_id`（= token `aud`）子域隔离 |
| 头像 | CF 形态用 R2 绑定 `PROFILE_FILES`（bucket 取 `storage.bucket`）；自托管用 `UNSELF_FILES` 的 S3 口（endpoint + 凭据）；未配置 = 头像能力关闭，界面不显示头像入口 |
| 模块文件（对象） | CF 形态每模块独立 R2 桶 `unself-<id>-files`（`storage.provider=r2`）；`storage.provider=s3` 或自托管给 S3 endpoint + 凭据（见 §4.2 矩阵） |
| KV / DO | KV 共享命名空间，键前缀 `unself.<模块id>.*`；DO 每模块独立类，天然隔离 |
| 模块自带库/桶 | **唯一例外**：模块在自己 env 里显式写了外部连接即为自管——core 不建、不碰、不迁、不删 |
| 音频 | 原始录音永不入桶，只存成员本机；云端只有派生文字（转写/纪要） |

**边界护栏**：表名前缀、禁止跨模块外键、按模块独立的迁移记账构成逻辑边界；物理边界由专属库/schema 本身提供（CF 已落地；自托管专属 schema + 凭据下发归下一阶段，见 modules.md §11）。

**卸载（所有权口径）**：停用 = 数据原地保留；卸载 = 平台按模块 id 删专属资源——CF 删整个专属 D1 库，自托管删专属 schema + 角色；模块自带库/桶平台不碰。要留底的模块先走 `GET /life/export` 导出（模块生命周期端点，见 [modules.md](modules.md) §8）。

**备份**：core 状态导一次；每个启用模块从其专属库/schema 导出（或走模块 `GET /life/export`）；对象存储整桶备份。模块自带库由部署者自行备份。



### 部署

部署编排与操作步骤见 [docs/deploy.md](deploy.md)，资源初始化见 [docs/flows.md](flows.md)。

**模块包**：官方模块和第三方都是普通 npm 包。worker 依赖打进 `worker.js`。字段表见 [docs/modules.md](modules.md)。

**部署目标与接入方式（#54/#63）**：一个实例 = 一个逻辑 core。部署只有 CF 这一种要特殊对待——能给它一条路由；其余的只要能连上 core，跑在哪我们不关心。接入只看有没有对外地址：有就直连，没有就反连由 core 转发，跟部署位置和运行体（`runtimes`：`worker` / `node`）都无关。核心留在 CF、模块放自有机器是常见组合，动机是把只有 CF 能做的事（DO / AI）留在免费额度内。接入两种的图见 [modules.md](modules.md) 4.1。

**邮件出站**：SMTP 发信与设置页 SMTP 连接测试共用 `@unself/mail-smtp` 的 465 隐式 TLS 会话实现；Worker 形态经 workerd 的 `cloudflare:sockets`，自托管 Node 运行体注入 `@unself/mail-smtp/node-tls-connect`（`node:tls`）适配同一 Socket 面。失败原因带结构化 `stage` + `code`。

**跨域与 hybrid 可达性（#63/#73）**：模块地址在安装时定——CF 部署时选挂到账号域名（core 建 zone 路由）或 workers.dev 子域（core 开子域），地址由 core 算出；已自己部署好的模块在同一个 tab 里填 id + 地址登记。地址不进清单，也不进模块 env，强制 https（仅 localhost 豁免）。外壳 CSP 的 `frame-src` 按注册表动态生成，模块页必须带 `frame-ancestors`，Core API 按注册表 origin 开 CORS。**「模块恒挂根路径」是不变式**——前缀剥离归宿主（CF wrapper / 反代 / 独立域名各自负责）。四个可达方向：

```mermaid
flowchart LR
  B["浏览器"]
  C["core / workbench"]
  M["模块"]

  B -->|"① 同源：session cookie"| C
  B -->|"② 仅直连：iframe → 模块地址<br/>需 frame-src 白名单 + frame-ancestors"| M
  M -->|"③ Core API：Bearer aud=模块id<br/>CORS 按 registry origin"| C
  C -->|"④ 仅反连：/m/id/ 转发"| M
```

**控制面与后端解耦（#64/#65）**：装配器写注册表与一次性 setup token 经 `ControlPlane` 接口（CF 直敲 D1 / 其他走部署的对应存储），SQL 与校验收在 core 与装配器共用模块；迁移记账按模块独立（#55 三护栏之一）。

**升级纪律**：已入主的迁移文件永不修改；schema 演进一律新增迁移文件（`000N_*.sql`），`migrations apply` 幂等收敛，真实用户升级不丢数据。

**运行时启停**：已部署模块由注册表开关控制——`enabled=false` 即边栏隐藏、core 停发对应 aud 的 token，存量 token 10 分钟内自然过期，数据原地保留。

**已知缺口**：setup 向导录入的 OIDC client secret 存于 core D1（无字段级加密），审计记录读取行为；字段级加密为远期选项。


#### 第三方模块发布契约

模块作者只发布对应 npm 包即可；部署永远是实例侧动作。

```mermaid
flowchart LR
  subgraph Author["模块作者（独立仓库 / registry）"]
    Pack["npm pack<br/>产出 npm 包"]
  end

  subgraph Instance["实例侧（工作台或自托管部署）"]
    Download["下载这个 npm 包"]
    Cf["CF：部署成 Worker"]
    Other["其他：跑同一个包"]
    Download --> Cf
    Download --> Other
  end

  subgraph Runtime["运行时"]
    Shell["壳 + 模块页<br/>同实例共存"]
  end

  Pack -->|"发布"| Download
  Cf ~~~ Shell
  Other ~~~ Shell
```

**模块包内容**：`npm pack` 的产物是什么、每项有什么要求，见 [docs/modules.md](modules.md) §2 包格式。

**信任无分级**：#42 不变——不区分官方/认证/任意，部署的人 = 信任决策者。但**「无分级」不等于「无信息」**：安装时展示版本、发布者、`sha512`、声明的 `permissions`，由部署者知情确认。

**模块来源只有 npm 包。** Cloudflare 和其他都是在跑这个包。npm registry、GitHub、内网 tarball 只是部署时从哪下载。下载后不解源码、不执行包里的脚本。

**主题与部署解耦**：模块产物里只有语义令牌名字（`var(--unself-*)`），没有值。部署时零令牌；值只在运行时由壳统一下发（见 [modules.md](modules.md) 第 9 节）。换主题不重部署模块。

> 完整字段表、`validate` 清单与发布流程见 [docs/modules.md](modules.md)。


### 跨模块协作三原语

会议记录压测沉淀的三条通用机制，所有模块同规适用：

**1. 核心代调与 act claim**：模块互通只走核心。核心代目标模块执行时签发双主体 token：`aud` = 目标模块，`sub` = 发起用户，`act.sub` = 发起模块。目标模块验签后知道“这是会议模块代 Alice 行动”，权限按 Alice 本人在目标模块的权限计算。

**2. 核心通用 ACL**：资源级权限（哪篇文档谁能读写）统一记在 core 库的 ACL 表（资源 URI + 用户 + 读/写位），各模块共用。审计一处、离职回收一处；“参会者天然可读纪要文档”即会议模块经核心写入的一条 ACL。

**3. SDK AI 能力**：模块经 SDK 调 `ai.complete()`，Provider 配置归核心（Workers AI 或外部 API），核心统一路由与记账；模块不自带 AI key。
