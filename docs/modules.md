# 模块契约与开发指南

> 给写模块的人（第三方和官方同一套规矩），也给部署模块的人。部署编排见 [docs/architecture.md](architecture.md)。
> 契约 v1。标「待定」的条目还没定案，别照着实现。

## 0. 一句话

声明一个 `manifest.json`，用 `@unself/sdk` 接认证、调 core 能力，能被连上——就这些。功能怎么实现、用什么框架、表结构怎么设计，平台一概不关心；数据放哪由部署环境定（见 4.2）。

模块是自包含的部署单元，靠三条通道跟壳协作：manifest（声明）、`@unself/sdk`（认证与调用）、Core API（能力面）。

## 1. 来源与身份

模块只有一种东西：npm 包。Cloudflare Worker 和其他部署方式都是在跑这同一个包。身份是包名（如 `@acme/unself-todo`）；`manifest.id` 只是默认命名来源，不是身份（见第 3、8 节）。官方模块也是普通 npm 包。npm registry、GitHub、内网 tarball 只是下载渠道，不是来源。

包必须已构建好：部署时不解源码、不跑包里的脚本。

**现成代码接入深度**（官方与第三方同规）：

| 深度 | 形态 | 适用 |
|---|---|---|
| L0 包壳 | 不改上游代码，manifest 包装成模块 | 无改造意愿的服务 |
| L1 前端适配 | 主题/导航/入口对齐契约，后端不动 | 现成 Web 应用门面化 |
| L2 契约改造 | 认证与存储对齐（token 验签、SDK 存储、表前缀） | 需要数据隔离与统一身份 |
| L3 深度重写 | fork 后改架构、删耦合、自维护 | 换回成本高于重写时 |

## 2. 包格式

`npm pack` 打出来的 npm 包，没有单独的打包器：

```
unself-todo-1.2.0.tgz
├─ manifest.json     契约声明（唯一必需，见第 3 节）
├─ worker.js         预构建、自包含；runtimes 含 worker 时必需
├─ assets/           模块页静态文件；只含 var(--unself-*) 名字，不含值
├─ migrations/       可选：000N_*.sql，用平台库时在模块专属库/schema 里建表（见第 6 节）
├─ config.schema     可选：配置页字段声明（见第 5 节）
├─ theme.json        可选：模块自己的皮肤（默认跟随实例主题）
├─ docker/           可选：Node 运行体的镜像/端口/健康检查参考；壳不消费
├─ LICENSE / NOTICE  许可证随包走；GPL 类模块必须自带
└─ package.json      npm 元数据；发 npm 用
```

`manifest.json` **在模块包根**（与 `package.json` 同级），这是唯一真相位置。作者直接写这份 JSON 提交进仓库，它不是构建产物：构建期只拿 `ModuleManifestSchema`（`core/contracts/src/manifest.ts`）校验，坏清单打不出包，但**不生成、不复制任何清单**——`dist/` 里没有第二份。安装器读的是包里这一份，模块进程运行时读的是自己包根这一份：同一个文件、同一个版本号。

`manifest.json` 是安装侧认的真相；`package.json` 只用于发 npm，两边版本号必须一致。**包里不能放**：`node_modules/`、密钥、测试残留、源码。`worker.js` 必须单文件自包含（依赖全 bundle），部署零安装，运行时没有装包机制。

### 2.1 通用约束（对所有模块成立）

- **地址不写进清单，也不写进 env**：地址是安装时的产物，壳装载与白名单只读注册表（见第 3、4 节）。
- **运行体只有 `worker` / `node` 两个值**。Dockerfile、compose、镜像只是分发形式，不是运行体——容器里跑的仍是 node，所以要声明 `node`。未声明的运行体安装时直接拒绝（见第 4 节）。
- **清单里没有 `storage` 字段**（已删）：数据落点由 core 按部署环境提供，不是清单声明、也不是安装选项（见 4.2）。
- **`permissions` 省略 = 不申请任何权限词**：没申请的权限去调对应 Core API，一律 403（见第 3、8 节）。
- **代码文件带 SPDX 头**：源文件、构建脚本第一行写 `SPDX-License-Identifier: <表达式>`，注释符随语言；分发物的对外许可写在 `manifest.license`，省略按 AGPL-3.0-only（见第 3 节）。

## 3. manifest.json 字段表（契约 v1）

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `id` | string，`^[a-z][a-z0-9-]+$` | ✅ | 默认命名来源。**不是实例身份**——实例 id 由 core 定，见第 8 节 |
| `version` | semver `x.y.z` | ✅ | 版本 |
| `runtimes` | `worker` / `node` 的子集 | ✅ | 能跑在哪。接入方式由地址决定，和运行体无关 |
| `route` | string，以 `/m/` 开头 | ✅ | 挂载路由建议值；同域路径制下由装配器生成 `/m/<id>/*` |
| `permissions` | 能力词表子集 | — | 向平台要的权限。**省略 = 不申请任何权限词**，调对应 Core API → 403 |
| `config` | 字段数组（见第 5 节） | — | 工作台设置页要填的项 |
| `compat` | `{ "min": "1.0", "max": "1.0" }` | — | 契约版本区间。省略 = 接受任意版本 |
| `description` | string | — | 壳上展示的一句说明 |
| `icon` | `^[a-z0-9-]+$`（Lucide 图标名） | — | 保留字段，壳不再读它（#443）：图标由模块产物根自带的 `favicon.svg` 提供，壳经 core 同源代理 `/api/modules/<id>/icon` 取，取不到回退模块名首字。不要 emoji |
| `coreOrigin` | string | — | 跨域时壳的 https origin。禁止 `*` |
| `license` | SPDX 表达式 | — | 不写则按 AGPL-3.0-only |

地址不写在清单里，也不写在 env 里——地址是**安装时的产物**：core 建 Worker 的，地址由 core 算出写进注册表；模块已自己部署好的，选「我已有地址」只登记 id + 地址；反连由 core 记成自己的 `/m/<id>/`。壳从注册表读地址当 iframe src。

权威校验：`core/contracts/src/manifest.ts` 的 `ModuleManifestSchema`。`permissions` 词表（权威定义在 `@unself/contracts`）：`storage` / `acl` / `notify` / `ai` / `realtime` / `mail`；不认识的能力安装时直接拒——悄悄忽略会让模块跑起来莫名其妙 403。

## 4. 部署位置与数据落点

部署位置部署者选，模块只声明 `runtimes`；没声明的运行体直接拒绝安装。数据落点**不选**，由 core 按部署环境提供（见 4.2）。接入只看有没有对外地址：

| 接入 | 判据 | 谁转发 |
|---|---|---|
| 直连 | 安装时给了地址 | 不转发，壳把模块页当 iframe 指过去 |
| 反连 | 没有地址 | core 转发（`/m/<id>/`） |

### 4.1 跑在哪，和「谁转发请求」不是一回事

```mermaid
flowchart LR
  B["浏览器<br/>模块页"]
  C["core / workbench<br/>验签 + /m/id/ 宿主"]
  subgraph DEP["模块部署：npm 包跑在哪都行"]
    D["模块 A<br/>有对外可访问地址"]
    R["模块 B<br/>NAT 后，无直连地址"]
  end
  K[("core 代管的库<br/>module_kv")]
  S[("模块自己的库 / 桶")]

  B -->|"方式一：iframe 直连模块地址"| D
  B -->|"方式二：经 core /m/&lt;id&gt;/ 访问"| C
  C <-->|"WebSocket 拨号 + 隧道帧转发"| R

  D -->|"Core API：Bearer aud=模块 id"| C
  R -->|"Core API：Bearer aud=模块 id"| C
  C -->|"平台库：键值走 Core API"| K
  D -.->|"自带库：接线归模块"| S
  R -.->|"自带库：接线归模块"| S
```

两条路认证完全一致，换接入方式不改模块代码；反连下 core 是所有模块流量的中转，流量大的模块更适合直连。

### 4.2 数据落点：随 core 走，跨环境不承诺

落点不是模块属性和安装选项，**由部署环境推出**，默认由 core 提供：

- CF 形态：core 给模块开一个**专属 D1 库**并绑定（模块不写连接串）
- 自托管形态：core 在核心库里开**专属 schema + 专属角色**，握手时下发连接串（模块代码仍按 D1 形状写，`env.DB` 由适配层承担）
- 头像：CF 形态用 R2 绑定 `PROFILE_FILES`（不支持 S3）；自托管走 `UNSELF_FILES` 的 S3 口（endpoint + 凭据）；未配置 = 头像能力关闭，界面不显示头像入口
- 模块文件：CF 形态每模块独立桶 `unself-<id>-files`（`storage.provider=r2`）；`storage.provider=s3` 或自托管给 S3 endpoint + 凭据

**模块自带库/桶是唯一的例外**：模块在自己 env 里显式写了外部连接，即为自管——core 不建、不碰、不迁、不删。

`docs` 模块两种落点都支持：core 握手为 PG 后端时接平台下发的专属 schema（`MODULE_DB_DSN`），否则落模块自带 SQLite（`DOCS_DB_PATH`）。

**混搭（模块与 core 不同环境）不承诺支持**，但留缝：模块侧可用第 4 节的「直连」接入（登记模块 id + 地址，https 强制、localhost 豁免），存储面不跨环境——跨环境时模块自带存储。有意排除的组合见下表。

| core 部署在 | 模块部署在 | 平台库 | 平台文件桶 |
|---|---|---|---|
| CF | CF | ✅ 专属 D1 绑定 | ✅ 每模块独立桶 `unself-<id>-files`（`storage.provider=r2`）；`provider=s3` 时为部署者自备 S3 |
| 自托管（PG） | 自托管同网 | ✅ 专属 schema + 凭据 | ✅ S3 endpoint + 凭据 |
| CF | 自托管 | ❌ D1 没有网络端点，连不上 | ✅ R2 的 S3 API + 凭据 |
| 自托管（PG） | CF | ❌ Worker 禁连私网（要走 Hyperdrive + Tunnel / Workers VPC，归用户自担） | ✅ S3 over HTTPS |
| 任意 | 模块自带库/桶 | — core 不碰 | — core 不碰 |

`provider=r2` 时模块拿到各自的独立桶，按桶隔离；`provider=s3` 时模块共用部署者给的桶与凭据，隔离由部署者按桶授权决定。

让 CF 形态的 core 改用外部 PG 等于换后端（CF 数据层是 D1 形状），不在本契约范围。

## 5. 配置页（config schema）

`config` 只声明模块自己的 env 里有哪些项，没有安装器向导渲染这张表：

```jsonc
"config": [
  { "key": "DATABASE_URL", "label": "PostgreSQL 连接串",
    "type": "secret", "required": true, "test": "pg" },
  { "key": "REGION", "label": "区域", "type": "enum",
    "options": ["us", "eu", "ap"], "default": "ap" }
]
```

| 字段 | 说明 |
|---|---|
| `key` | 环境变量 / secret 名 |
| `label` | 中文标签（部署者看到的就是这个） |
| `type` | `string` / `secret` / `number` / `boolean` / `enum` / `url` / `json` / `oauth` |
| `required` / `default` / `options` | 必填、缺省值、`enum` 候选 |
| `test` | 可选连接测试标识（`pg` / `s3` / `http`） |

配置写在模块自己的 env 里，core 不代填。平台提供的库与桶不写进 env——落点随部署环境（见 4.2）。只有模块自带存储时，才在自己的 env 里写连接串。

## 6. 迁移契约（硬）

只对使用平台提供库的模块有意义（CF 专属 D1 / 自托管专属 schema）；自带库的模块自己管。

1. **逐条幂等**：整份文件跑成功才记账，失败重跑会整份重放——`CREATE TABLE/INDEX` 带 `IF NOT EXISTS`，`INSERT` 用 `OR IGNORE` / `OR REPLACE`。
2. **只写增量安全的语句**：`CREATE` / `ADD COLUMN` / `CREATE INDEX`；破坏性变更走 expand/contract（加新 → 迁数据 → 弃用旧的，不删）。
3. 表名以 `<模块id>_` 开头；不许跨模块外键；文件名 `000N_描述.sql`，**只增不改**。

## 7. 打包与发布

作者自己构建好产物，用 npm 自己的命令打包发布：`npm pack` → `npm publish`。npm registry、GitHub、内网地址只决定从哪下载。

热更边界：重新上传模块 Worker 即可，core 不停机；已打开的页面要刷新才拿到新资产；迁移必须向后兼容（见第 6 节）；契约版本或权限变了，核心在装配期重签 module-token。装的是包的一个版本，升级显式换版本，不会偷偷换包。

## 8. 运行时契约

```mermaid
flowchart LR
  B["浏览器<br/>模块页"]

  subgraph CORE["core / workbench"]
    direction TB
    K["/.well-known/jwks.json<br/>core 签名公钥"]
    A["/api/module-api/*<br/>验模块 token（aud=模块 id）<br/>按注册表 permissions 放行"]
    T["隧道转发 /m/id/<br/>仅反连模式"]
    L["/life/export · /life/purge<br/>模块生命周期端点<br/>备份导出 / 模块侧清除"]
  end

  subgraph MOD["模块（同一份 npm 包，两种部署形态）"]
    direction TB
    V["本地验签<br/>入站 token：core 签发，aud=模块 id<br/>用注入的 JWKS 验（零运行时联网）"]
    H["业务 HTTP<br/>恒挂根路径<br/>出入两向共用同一枚模块 token"]
  end

  B -->|"① 直连：iframe 指向模块地址<br/>跨域；CORS + frame-ancestors"| H
  B -->|"② 反连：同源 /m/&lt;id&gt;/<br/>免 CORS"| T
  T <-->|"模块主动 WS 拨号<br/>隧道帧转发"| H

  K -.->|"交付一次<br/>core 建的 Worker 走 vars 注入<br/>反连随握手下发<br/>自建地址只能填 env"| V
  V -->|"验签通过才进业务<br/>两种模式共用"| H
  H -->|"Bearer 模块身份 token<br/>storage / notify（501 预留）"| A

  L -.->|"直连：直接 HTTP 调模块"| H
  L -.->|"反连：经 WS 隧道"| T
```

- **身份**：模块只认 core 签发的短时 token（`aud` = 模块 id），本地验签，业务请求零网络。token 由壳调核心签发、postMessage 交给 SDK（不进 URL / Cookie / 日志），SDK 静默续期——模块只消费，不参与签发。公钥按部署形态交付一次：
  - **core 建的 Worker**：装配器部署期注入 `vars.CORE_JWKS_JSON`（= `GET /.well-known/jwks.json` 响应体原文）。
  - **反连**：`@unself/sdk/host` 建连成功后随 `POST /api/modules/connect-manifest` 响应取回（与 `{ id }` 同一次往返），重连刷新。
  - **自己部署只登记地址**：没有自动通道，部署者写进模块 env `CORE_JWKS_JSON`。
  - env 里有非空 `CORE_JWKS_JSON` 时以它为准。取不到或残缺 → 需要验签的接口一律 503（CF 侧残缺拒绝启动）。换钥后没重新取到的模块验签全失败，恢复靠重连 / 重跑部署 / 改 env 重启。

  | 参数 | 取值 | 理由 |
  |---|---|---|
  | 形态 | 核心签名的 JWT | 模块只验签，不需懂 OIDC |
  | aud | 模块 id | token 不能跨模块重放 |
  | 有效期 | 10 分钟 + 静默续期 | 短时效是主要吊销手段 |
  | sub | 核心内部稳定用户 id | 换身份源不影响模块数据 |
  | 交付 | postMessage 握手 | 不进 URL、Cookie、日志 |

  **全系统只有核心对接外部 OIDC，模块只认识核心。** 踢人 = 核心停发 token + 广播停用事件，10 分钟过期兜底；登出 = 壳广播登出，模块丢弃 token。
- **Core API**：带 `Authorization: Bearer <模块 token>` 调 `/api/module-api/*`，权限真值是服务端注册表快照里的 `permissions` 声明，**没声明就调用 → 403**。现有端点：`storage` 的 get/put/delete/list（`/api/module-api/storage/:key`、列键）、`notify`（站内通知）、`acl` 的成员目录（`GET /api/module-api/acl/members?keyword=`，回全部 active 成员的 `{ id, displayName, avatarUrl }`；是否排除调用者自己由模块自行决定（如日历的邀请选人框在前端排除自己）；与 `/api/admin/members` 同表，投影更窄）；`ai` / `realtime` / `mail` 门禁已生效、端点 501 预留。
- **根路径**：模块代码按部署在根路径写，`/m/<id>/` 前缀由宿主剥掉，模块不实现前缀逻辑。
- **CSP / CORS**：自托管模块页必须带 `frame-ancestors <壳的 origin>`；`coreOrigin` 跨域必填，禁止 `'*'`。
- **卸载前确认**：壳在真正销毁模块 iframe 前向模块发 `{type:'before-unmount'}`；模块须回 `{type:'unmount-ok'}`（允许卸载）或 `{type:'unmount-cancel'}`（有未保存内容，拒绝卸载），壳收到 `unmount-cancel` 则保留当前模块不切。origin 校验与现有通道一致（壳只认 `frameOrigin` 且 `event.source === iframe.contentWindow`，模块只认 `coreOrigin`）；壳等待 2000ms，超时或无回应一律按 `unmount-ok` 处理。常驻帧仅隐藏（`display:none`）不销毁时不发该消息。
- **SDK 只有一种用法**：`import { x } from '@unself/sdk'`，普通依赖，平台不注入、模块不自带副本。
- **健康检查与生命周期**：`GET /api/health`；`GET /life/export`、`POST /life/purge`——模块生命周期端点（备份导出与模块侧清除）。卸载由平台删专属资源（见 [architecture.md](architecture.md)），不经这些端点。
- **反连宿主**：`@unself/sdk/host`，env `UNSELF_CORE_URL` + `UNSELF_MODULE_KEY`，可选 `UNSELF_MODULE_ADDR`；不读 `.env` 文件，加载归调用方。
- **env 与执行上下文是注入的**：模块写 `(request, env, ctx)`，CF 由平台注入，自部署由 host 注入（`moduleEnv.durableObjects` / `moduleEnv.alarms`，见 `@unself/sdk/host` 的类型定义）。
- **入口**：`@unself/sdk/host` 只给反连宿主（`startDialHome`、`serveSdkAssetsFrom`、隧道帧类型）与 DO 替身（`createDurableObjectRuntime`、`createMemoryAlarmStore` 及其类型）。数据库面拆成三个子路径：
  - `@unself/sdk/host/sqlite`：`createSqliteD1` 与 `SqliteD1*` 类型
  - `@unself/sdk/host/pg`：`createPostgresD1` 与 `Pg*` / `PostgresD1*` 类型
  - `@unself/sdk/host/migrations`：`applyModuleMigrations` / `readModuleMigrations` 与 `ModuleMigration*` 类型

  分开是因为 `pg` 是 CJS，打进 bundle 就炸：不碰数据库的模块只 import `@unself/sdk/host`，不会被牵连。用了 PG 的模块自己把 `pg` 标 external，并在 `dependencies` 里声明。
- **实例 id**：注册时定死，落注册表，`/m/<id>/`、隧道分片、`aud`、存储记账、审计全用它。模块不得硬编码自己的 id：反连由握手响应 `{ id }` 下发（host 负责交给模块），CF 部署态不需要知道。
- **入站路径**：直连和反连对模块不可见——模块只实现普通 HTTP 处理（见第 4.1 节）。

## 9. 前端与主题契约

**总纲**：平台定「名字」和默认值，开放「值」。模块只写 `var(--unself-*)`，页里不放具体值。

### 令牌清单（只增不改、不改名、不删项）

| 类别 | 令牌 |
|---|---|
| 颜色 | bg / surface / surface-hover / surface-active / border / border-strong / text / text-secondary / text-tertiary / primary / primary-hover / primary-soft / danger / danger-soft / success / info / warning / scrim |
| 间距 | space-1 / 2 / 3 / 4 / 5 / 6 / 8 |
| 圆角 | radius-sm / md / lg / full |
| 字号 | font-size-xs / sm / base / lg / xl / 2xl |
| 阴影 | shadow-card / shadow-pop |
| 其他 | focus-ring |
| 动效 | duration-fast / normal / slow / shake / spin / shimmer / wave；ease-out / ease-page-turn / ease-spring；motion-press-scale / motion-lift-y |

边框分工：`border` 给卡片、分割线、日历网格；`border-strong` 给输入框、选择框等交互控件外框。

前缀一律 `--unself-`。数值骨架属契约，组合用法归模块作者；全部动效带 `prefers-reduced-motion` 降级。

### 主题包与注入

主题包 = 一份「语义名 → 值」的 JSON，带 `schemaVersion` 和 schema 校验；部分覆盖合法，值不合法部署时报错，不静默吞。

| 通道 | 做法 |
|---|---|
| 同源直注 | 模块挂 `/m/<id>/` 同域时，壳向 iframe 的 `contentDocument` 注入 `<style id="unself-tokens">` |
| SDK 握手 | 壳在 ready 握手时 postMessage 下发 `{type:'tokens', tokens}`，SDK 写入 `:root` |

优先级：模块内覆盖 > 实例主题 > 平台默认；模块主题只在模块文档内生效。主题值存实例配置、短 TTL 读取，换皮不重部署。SDK 接口：自动跟随（默认）、`sdk.getTokens()`、`sdk.applyTheme(partial)`（只影响自己文档）；不引 SDK 标准件 = 独立皮肤，允许。

## 10. 兼容与升级

契约版本**只在破坏性变更时才 bump**，增量变更不拦人。`compat` 省略 = 接受任意版本；注册表记着安装时的契约版本，core 升级时据此发现破坏 → 停用模块并提示，`--allow-incompatible` 可硬上。

## 11. 待定

| 项 | 归属 |
|---|---|
| `permissions` 词表的对外可见面 | `@unself/sdk` 具名导出 |
| 发版约定（破坏性变更定义、弃用周期、CI 卡点） | 留档待定 |
| 模块 SQL 的方言收敛（现按 SQLite 写法落） | 下一阶段 |
| `oauth` 类型配置字段的交互细节 | 下一阶段 |
| 自托管形态的专属 schema + 凭据下发（当前只有 CF 的专属 D1） | core 下一阶段 |
