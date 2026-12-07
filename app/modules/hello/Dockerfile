# SPDX-License-Identifier: AGPL-3.0-only
# docker 跑法（#111）：镜像 = npm 包的薄壳——装包、跑同一个 bin；配置全走 env。
# 构建上下文须含已 pack 的 tarball（pnpm pack --pack-destination .）。
# OCI source 标签让 GHCR 把包自动关联到源码仓库——首推即关联，不再依赖手动配 Actions access。
FROM node:22-alpine
LABEL org.opencontainers.image.source=https://github.com/UN-Self/unself
WORKDIR /app
COPY unself-hello-*.tgz ./module.tgz
RUN npm install -g ./module.tgz && rm module.tgz
EXPOSE 8790
CMD ["unself-hello"]
