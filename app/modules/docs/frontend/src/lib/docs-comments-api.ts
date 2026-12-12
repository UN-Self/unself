// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 评论 HTTP 边界（D18）：与 issue #448 官方契约逐字对齐
 * （原文同步 `docs/modules.md`，评论端点已由组员C 的 D16 落进路由表）。
 *
 * - `GET  /api/docs/:id/comments`         读权限即可
 * - `POST /api/docs/:id/comments`         读/发：能读即可（viewer 也可评论）
 * - `DELETE /api/docs/:id/comments/:cid`  仅评论作者或文档 owner
 *
 * 软删口径：删除不抹行，列表返回带 `deletedAt` 的占位（前端显示「该评论已删除」）。
 * 错误码沿用 docs 现有词表（invalid_request / not_found / forbidden / …），前端只翻译。
 */
import { DocsApiError } from './docs-api'

/** 评论行：`deletedAt` 非空即软删占位（表 docs_document_comments.deleted_at）。 */
export interface DocComment {
  id: string
  docId: string
  authorId: string
  authorName: string
  body: string
  createdAt: string
  deletedAt?: string | null
}

export interface CommentsApi {
  /** 时间线按 created_at 升序；软删行带 deletedAt 返回（占位防跳变）。 */
  listComments(docId: string): Promise<DocComment[]>
  addComment(docId: string, body: string): Promise<DocComment>
  /** 软删：打 deleted_at 标记，行不消失。 */
  deleteComment(docId: string, commentId: string): Promise<void>
}

export interface HttpCommentsApiOptions {
  /** 接口地址前缀，默认 `'.'`（相对当前页面）；理由见 docs-api.ts。 */
  baseUrl?: string
  /** 从壳拿到的短时模块 token（aud=docs）。 */
  getToken: () => string | null
}

function authHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== null && token !== '') headers.authorization = `Bearer ${token}`
  return headers
}

async function readErrorCode(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json()
    if (typeof body === 'object' && body !== null && 'error' in body) {
      const code = (body as { error: unknown }).error
      if (typeof code === 'string') return code
    }
  } catch {
    // 非 JSON 响应：落到兜底码
  }
  return 'unknown'
}

export function createHttpCommentsApi(options: HttpCommentsApiOptions): CommentsApi {
  const base = options.baseUrl ?? '.'

  function commentsPath(docId: string): string {
    return `${base}/api/docs/${encodeURIComponent(docId)}/comments`
  }

  return {
    async listComments(docId: string): Promise<DocComment[]> {
      const response = await fetch(commentsPath(docId), {
        headers: authHeaders(options.getToken()),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
      const body = (await response.json()) as { items?: unknown }
      return Array.isArray(body.items) ? (body.items as DocComment[]) : []
    },

    async addComment(docId: string, body: string): Promise<DocComment> {
      const response = await fetch(commentsPath(docId), {
        method: 'POST',
        headers: authHeaders(options.getToken()),
        body: JSON.stringify({ body }),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
      return (await response.json()) as DocComment
    },

    async deleteComment(docId: string, commentId: string): Promise<void> {
      const response = await fetch(`${commentsPath(docId)}/${encodeURIComponent(commentId)}`, {
        method: 'DELETE',
        headers: authHeaders(options.getToken()),
      })
      if (!response.ok) throw new DocsApiError(await readErrorCode(response), response.status)
    },
  }
}
