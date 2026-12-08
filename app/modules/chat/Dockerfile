# SPDX-License-Identifier: AGPL-3.0-only
# Chat 本地容器：镜像只装已打包 npm 模块并运行同一个 Node 入口。
# （worker 业务代码源自 aozorae/Edgechat 搬运，GPL-3.0-only，逐文件出处见 MIGRATION-NOTES.md。）
# OCI source 标签让 GHCR 把包自动关联到源码仓库——首推即关联，不再依赖手动配 Actions access。
FROM node:22-alpine
LABEL org.opencontainers.image.source=https://github.com/UN-Self/unself
WORKDIR /app
COPY unself-chat-*.tgz ./module.tgz
RUN npm install -g ./module.tgz && rm module.tgz
EXPOSE 8790
CMD ["unself-chat"]
