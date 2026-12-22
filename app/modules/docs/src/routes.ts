// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 路由表（issue #358 · §6 API）。**这张表是本模块路径/方法/动作的唯一真值**：
 * `app.ts` 按它注册，测试按它逐行验（少一行、多一行、方法写错都会红）。
 *
 * 动作只取 auth/policy.ts 的三值（read/write/delete），不另造端点级权限词：
 * - POST 新建 → write（新建者即 owner，见 §5）
 * - GET 列表/详情 → read
 * - PUT 保存 → write
 * - DELETE 软删 → delete（owner 专属）
 */
import type { Action } from './auth/policy';

/** 本模块用到的 HTTP 方法（与 §6 端点表一一对应）。 */
export type DocsRouteMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** 一条路由：方法 + 路径 + 所需动作。 */
export interface DocsRoute {
  method: DocsRouteMethod;
  path: string;
  action: Action;
}

/** 十三个端点（顺序即文档顺序，测试按此顺序逐条验）。 */
export const DOCS_ROUTES: readonly DocsRoute[] = [
  { method: 'POST', path: '/api/docs', action: 'write' },
  { method: 'GET', path: '/api/docs', action: 'read' },
  { method: 'GET', path: '/api/docs/:id', action: 'read' },
  { method: 'PUT', path: '/api/docs/:id', action: 'write' },
  { method: 'DELETE', path: '/api/docs/:id', action: 'delete' },
  // 目录只要求已认证；action 字段取最接近的 read，实际不做文档角色裁决。
  { method: 'GET', path: '/api/users', action: 'read' },
  { method: 'GET', path: '/api/docs/:id/comments', action: 'read' },
  // viewer 可评论：能读即可，action 取 read。
  { method: 'POST', path: '/api/docs/:id/comments', action: 'read' },
  // 删除评论：评论作者或文档 owner，action 层再判。
  { method: 'DELETE', path: '/api/docs/:id/comments/:cid', action: 'read' },
  // 成员管理仅 owner，action 层按 owner 专属裁决。
  { method: 'GET', path: '/api/docs/:id/members', action: 'read' },
  { method: 'PUT', path: '/api/docs/:id/members/:userId', action: 'write' },
  { method: 'DELETE', path: '/api/docs/:id/members/:userId', action: 'write' },
  // 文档级共享仅 owner。
  { method: 'PUT', path: '/api/docs/:id/access', action: 'write' },
];
