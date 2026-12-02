# Unself

> Pluggable, self-hosted team workspace on Cloudflare

## 这是什么

Unself 是跑在你自己 Cloudflare 账户上的团队工作台。不是 SaaS，没有中央租户，一次部署就是一个团队。

小团队要协作，又不想为用不上的功能付费，也不想把数据交给第三方。组件化部署还有安装，不要的不部署、不花钱。想要而还没有的，按契约自己写，或者装别人写的。

**适合**：2–10 人、能接受数据放在自己云账户里的团队。
**不适合**：要富文本协同文档、百人视频会议、原生 App 后台推送的重度场景（差异明说见 [docs/product.md](docs/product.md)）。

## 最短部署路径

> 一条命令 `npx @unself/installer@latest` 部署到 Cloudflare：

```sh
npx @unself/installer@latest
```

根据installer的指引走完安装流程即可。

## 其他部署范式

见 [docs/deploy.md](docs/deploy.md)。

> 贡献者 / 仓库内运行：使用线上打好的测试包，或者本地的打的 npm 包，项目唯一分发形式仅有 npm 包。


## 你要准备的

| 项 | 要求 |
|---|---|
| Cloudflare 账号 | 免费套餐即可（<https://dash.cloudflare.com/sign-up>） |
| 域名 | 可选：没有就用 workers.dev 免费域名 |
| 费用 | 免费额度够 10 人左右团队|

## 装模块

### 从 0 开始
 - 跟随 `installer` 指引在对应的步骤顺带安装上需要的模块（仅限部署在 Cloudflare）

### 已有 `workbench`

 - 在 workbench 里新建模块，填 Cloudflare API token以及对应的npm包名称，部署成 Worker。
 - 自己拿npm包部署在你想的地方。根据 `workbench` 指引将模块连接上 `workbench`。

资源只有两类。一类是CF提供的，一类是自己提供的。（数据库、对象存储等等）

细节见 [docs/deploy.md](docs/deploy.md) 和 [docs/flows.md](docs/flows.md)。模块包格式见 [docs/modules.md](docs/modules.md)。

## 贡献

贡献流程与 DCO 见 [CONTRIBUTING.md](CONTRIBUTING.md)（设计变更必须先改设计文档）。

## 文档

[产品定位](docs/product.md) · [架构契约](docs/architecture.md) · [模块契约](docs/modules.md) · [部署](docs/deploy.md) · [路线图](docs/roadmap.md) · [测试标准](docs/testing.md) · [索引](docs/PRODUCT_SPEC.md)

## 许可证

- `app/workbench`、`core/*`、自研模块为 **AGPL-3.0**（根 [LICENSE](LICENSE)）。
- `app/modules/chat` 源自 EdgeChat，是 **GPL-3.0**（见 [NOTICE](NOTICE)）。
- 第三方归属见 NOTICE 与 `third_party/components.yaml`。
