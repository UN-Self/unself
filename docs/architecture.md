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
- 部署双路径（#101，2026-10-18）：云路径 = installer 专用且扩展；自管路径 = Docker/混搭全自管，壳内 URL 接入（#102），installer 非必须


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

规则：**状态存储归模块，基础设施服务归核心；数据边界靠契约执行，不靠物理分库。**

```text
D1：core 库（用户、角色、模块注册表、会话、审计、setup token）
    modules 库（平台记账表 module_kv + core 落点模块的自建表，表前缀 = 模块 id）
    模块要用 core 的库，连上之后按安装时选定的落点初始化

S3：core 自己的桶。模块连上 core 之后，按安装时选定的落点向 core 初始化，不另做存储适配层
音频：原始录音永不入桶，只存成员本机；云端只有派生文字（转写/纪要）
KV：共享命名空间，键前缀 unself.<模块id>.*
DO：每模块独立 DO 类，存储天然隔离
```

**为什么不分库**：分库才能换来的物理隔离，SDK 前缀收口 + 禁止跨模块外键已经兜住了；要单独导出，按表导出也能做；10 人规模谈不上写入争抢（D1 单写者，日写入千行级）。而分库要吃掉免费额度 7/10（上限 10 库/账户）并复杂化部署编排。边界执行者三件套：SDK 存储接口（模块拿不到裸连接）、禁止跨模块查询与外键（SDK 层拒绝）、按模块版本化的迁移。

**core 为什么单独一库**：登录、权限、审计是平台命脉，值得单独砌一道物理墙——modules 库里哪个模块 purge 出事或者迁移失控，都炸不到 core。代价 1/10 额度。

**模块生命周期接口**（manifest 之外每模块必须实现）：

```ts
export(): Promise<ExportBundle>   // 按表前缀全量导出：JSON + 文件引用
purge():  Promise<void>           // 彻底清除本模块全部表与对象前缀
```

管理员卸载模块三选一：保留数据（默认）/ 导出并删除 / 直接删除。备份 = core 导一次 + modules 按表导出启用模块 + R2 整体，官方提供脚本。



### 部署

部署编排与操作步骤见 [docs/deploy.md](deploy.md)，资源初始化见 [docs/flows.md](flows.md)。

**模块包**：官方模块和第三方都是普通 npm 包。worker 依赖打进 `worker.js`。字段表见 [docs/modules.md](modules.md)。

**部署目标与接入方式（#54/#63）**：一个实例 = 一个逻辑 core。部署只有 CF 这一种要特殊对待——能给它一条路由；其余的只要能连上 core，跑在哪我们不关心。接入只看有没有对外地址：有就直连，没有就反连由 core 转发，跟部署位置和运行体（`runtimes`：`worker` / `node`）都无关。核心留在 CF、模块放自有机器是常见组合，动机是把只有 CF 能做的事（DO / AI）留在免费额度内。接入两种的图见 [modules.md](modules.md) 4.1。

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

**升级纪律**：已入主的迁移文件永不修改；schema 演进一律新增迁移文件（`000N_*.sql`），`migrations apply` 幂等收敛——替代 M0「直改 init.sql」的做法，真实用户升级不丢数据。

**运行时启停**：已部署模块由注册表开关控制——`enabled=false` 即边栏隐藏、core 停发对应 aud 的 token，存量 token 10 分钟内自然过期，数据原地保留。

**已知缺口**：setup 向导录入的 OIDC client secret 存于 core D1（无字段级加密），审计记录读取行为；字段级加密为远期选项。


#### 第三方模块发布契约

模块作者只发布对应 npm 包即可；部署永远是实例侧动作。

```mermaid
flowchart LR
  subgraph Author["模块作者（独立仓库 / registry）"]
    Pack["npm pack<br/>产出 npm 包"]
  end

  subgraph Instance["实例侧（工作台或自管部署）"]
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

**信任无分级**：#42 不变——不区分官方/认证/任意，部署的人 = 信任决策者。但**「无分级」不等于「无信息」**：安装时展示版本、发布者、`sha512`、声明的 `permissions` 与 `storage`，由部署者知情确认。

**模块来源只有 npm 包。** Cloudflare 和其他都是在跑这个包。npm registry、GitHub、内网 tarball 只是部署时从哪下载。下载后不解源码、不执行包里的脚本。

**主题与部署解耦**：模块产物里只有语义令牌名字（`var(--unself-*)`），没有值。部署时零令牌；值只在运行时由壳统一下发（见 [modules.md](modules.md) 第 9 节）。换主题不重部署模块。

> 完整字段表、`validate` 清单与发布流程见 [docs/modules.md](modules.md)。


### 跨模块协作三原语

会议记录压测沉淀的三条通用机制，所有模块同规适用：

**1. 核心代调与 act claim**：模块互通只走核心。核心代目标模块执行时签发双主体 token：`aud` = 目标模块，`sub` = 发起用户，`act.sub` = 发起模块。目标模块验签后知道“这是会议模块代 Alice 行动”，权限按 Alice 本人在目标模块的权限计算。

**2. 核心通用 ACL**：资源级权限（哪篇文档谁能读写）统一记在 core 库的 ACL 表（资源 URI + 用户 + 读/写位），各模块共用。审计一处、离职回收一处；“参会者天然可读纪要文档”即会议模块经核心写入的一条 ACL。

**3. SDK AI 能力**：模块经 SDK 调 `ai.complete()`，Provider 配置归核心（Workers AI 或外部 API），核心统一路由与记账；模块不自带 AI key。
