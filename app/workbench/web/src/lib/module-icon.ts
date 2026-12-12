// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 模块图标（#443）：图标归模块自己——每个模块产物根自带的 `favicon.svg` 就是它在壳里的样子，
 * 壳只负责渲染。
 *
 * 地址不直接拼 `/m/<id>/favicon.svg`：workers.dev 形态没有 zone 路由
 * （`core/contracts/src/cf-routing.ts`），拿壳 origin 拼 `/m/<id>` 会命中 SPA 回退（回 HTML）；
 * 跨域模块又会被 `img-src 'self'` 拦。所以统一走 core 的同源代理 `/api/modules/<id>/icon`，
 * 由 core 按注册表 entry 服务端取图——两种挂载形态一套路径，CSP 不用放宽。
 *
 * 取不到（模块没带 / 模块挂了 / 代理回 404）时渲染层回退模块名首字。
 * manifest 的 `icon` 字段仍留在契约里，但壳不再读它。
 */

/** 模块图标的同源地址（core 代理）；响应不是图片时后端回 404，壳据此回退首字。 */
export function moduleIconUrl(moduleId: string): string {
  return `/api/modules/${encodeURIComponent(moduleId)}/icon`
}

/** 回退字符：模块名（id）首字，转大写展示。 */
export function moduleInitial(moduleId: string): string {
  const first = moduleId.trim().charAt(0)
  return first ? first.toUpperCase() : '?'
}
