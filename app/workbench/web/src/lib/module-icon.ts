// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 模块图标（#443）：图标归模块自己——每个模块产物根自带的 `favicon.svg` 就是它在壳里的样子，
 * 壳从同源路径 `/m/<id>/favicon.svg` 取（直连走 zone 路由，反连走隧道转发，同源故不动 CSP）。
 * 取不到（加载失败）回退模块名首字。manifest 的 `icon` 字段仍留在契约里，但壳不再读它。
 */
export function moduleIconUrl(moduleId: string): string {
  return `/m/${encodeURIComponent(moduleId)}/favicon.svg`
}

/** 回退字符：模块名（id）首字，转大写展示。 */
export function moduleInitial(moduleId: string): string {
  const first = moduleId.trim().charAt(0)
  return first ? first.toUpperCase() : '?'
}
