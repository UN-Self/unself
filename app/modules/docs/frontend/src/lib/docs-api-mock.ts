// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 内存版 docs API：让编辑器在 D5 落地前就能真跑（含 409 冲突）。
 *
 * 行为刻意贴着后端实现（PR #366 repo/documents.ts）：
 * - baseVersion 与库内 version 不等 → 409，并把服务端当前行带回来；
 * - 保存成功 version + 1，updatedAt 刷新；
 * - viewer 写入 → 403 forbidden。
 * 这样「联调时才发现语义不对」的坑，在这里就撞掉。
 */
import { DocsApiError, type DocsApi } from './docs-api'
import type { CommentsApi, DocComment } from './docs-comments-api'
import type { DocMember, ShareApi, ShareUser } from './docs-share-api'
import type {
  AccessLevel,
  CreateDocRequest,
  Doc,
  DocDraft,
  DocRole,
  MemberRole,
  SaveRequest,
  SaveResult,
} from './docs-types'

// 类型定义在 docs-comments-api.ts（HTTP 边界）；这里 re-export 保持既有 import 路径不破
export type { CommentsApi, DocComment } from './docs-comments-api'
export type { DocMember, ShareApi, ShareUser } from './docs-share-api'

/** mock 额外暴露的「夹具开关」，只在原型/测试里用，不属于 DocsApi。 */
export interface MockDocsApi extends DocsApi {
  /** 模拟别人存了一版：版本号 +1，内容被改。用来制造 409。 */
  remoteSave(patch: Partial<DocDraft>): Doc
  setRole(role: DocRole): void
  current(): Doc
}

const SEED: Doc = {
  id: 'doc_seed_1',
  title: '云笺 · 设计取舍',
  content: [
    '# 云笺',
    '',
    '一个跑在自托管平台上的 Markdown 协作文档。',
    '',
    '## 有意不做的',
    '',
    '- 富文本、协同编辑（CRDT / OT）',
    '- 版本历史、全文搜索',
    '',
    '## 并发策略',
    '',
    '保存时带 `baseVersion`，服务端用 `UPDATE ... WHERE version = ?` 做条件更新：',
    '',
    '```sql',
    'UPDATE docs_documents',
    '   SET content = ?, version = version + 1',
    ' WHERE id = ? AND version = ? AND deleted_at IS NULL',
    '```',
    '',
    '影响 0 行即冲突，返回 409 与服务端当前内容，由前端让用户选「覆盖 / 重载 / 取消」。',
    '',
    '> 这不是实时系统，别包装成实时系统。',
  ].join('\n'),
  ownerId: 'u_1',
  version: 1,
  createdAt: '2026-11-17T10:00:00.000Z',
  updatedAt: '2026-11-17T10:00:00.000Z',
  role: 'owner',
  access: 'private',
}

function nowIso(): string {
  return new Date().toISOString()
}

export function createMockDocsApi(seed: Doc = SEED): MockDocsApi {
  let doc: Doc = { ...seed }

  return {
    current: () => ({ ...doc }),

    async getDoc(id: string): Promise<Doc> {
      if (id !== doc.id) throw new DocsApiError('not_found', 404)
      return { ...doc }
    },

    async saveDoc(request: SaveRequest): Promise<SaveResult> {
      if (doc.role === 'viewer') throw new DocsApiError('forbidden', 403)
      if (request.baseVersion !== doc.version) {
        return { ok: false, reason: 'conflict', current: { ...doc } }
      }
      doc = {
        ...doc,
        title: request.title,
        content: request.content,
        version: doc.version + 1,
        updatedAt: nowIso(),
      }
      return { ok: true, doc: { ...doc } }
    },

    /** D19 幂等新建：同 id 返回现有行（200 语义）；新 id 建 version=1 的行（201 语义）。 */
    async createDoc(request: CreateDocRequest): Promise<Doc> {
      if (request.id === doc.id) return { ...doc }
      doc = {
        id: request.id,
        title: request.title,
        content: request.content,
        ownerId: doc.ownerId,
        version: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        role: 'owner',
        access: 'private',
      }
      return { ...doc }
    },

    remoteSave(patch: Partial<DocDraft>): Doc {
      doc = {
        ...doc,
        title: patch.title ?? doc.title,
        content: patch.content ?? doc.content,
        version: doc.version + 1,
        updatedAt: nowIso(),
      }
      return { ...doc }
    },

    setRole(role: DocRole): void {
      doc = { ...doc, role }
    },
  }
}

/** 评论的 mock（D10）：接口形状待 D5 定稿，先按 RESTful 惯例留位（见 docs/评论契约提案.md）。 */
export function createMockCommentsApi(seed: DocComment[] = []): CommentsApi {
  const store = new Map<string, DocComment[]>()
  let seq = 0

  if (seed.length > 0) {
    const byDoc = new Map<string, DocComment[]>()
    for (const item of seed) {
      byDoc.set(item.docId, [...(byDoc.get(item.docId) ?? []), item])
    }
    for (const [docId, list] of byDoc) store.set(docId, [...list])
  }

  return {
    async listComments(docId: string): Promise<DocComment[]> {
      return [...(store.get(docId) ?? [])]
    },
    async addComment(docId: string, body: string): Promise<DocComment> {
      seq += 1
      const comment: DocComment = {
        id: `c_${seq}`,
        docId,
        authorId: 'u_1',
        authorName: '我',
        body,
        createdAt: nowIso(),
        deletedAt: null,
      }
      store.set(docId, [...(store.get(docId) ?? []), comment])
      return comment
    },
    async deleteComment(docId: string, commentId: string): Promise<void> {
      const list = store.get(docId) ?? []
      store.set(
        docId,
        list.map((item) =>
          item.id === commentId && item.deletedAt == null ? { ...item, deletedAt: nowIso() } : item,
        ),
      )
    },
  }
}


/** 共享面板默认目录（mock 自证渲染用）。 */
const MOCK_USERS: ShareUser[] = [
  { userId: 'u_1', displayName: '我', avatarUrl: null },
  { userId: 'u_2', displayName: '张三', avatarUrl: null },
  { userId: 'u_3', displayName: '李四', avatarUrl: null },
  { userId: 'u_4', displayName: '王五', avatarUrl: null },
]

export interface MockShareApiOptions {
  /** 当前文档 owner（不能被加为成员）；默认 u_1。 */
  ownerId?: string
  /** 各文档的初始成员行。 */
  seed?: Record<string, DocMember[]>
  /** 目录用户；默认含 u_2 / u_3 / u_4。 */
  users?: ShareUser[]
}

/** 共享面板的 mock（issue #448 D17）：成员增删改 + 三档 access + 目录搜索。 */
export function createMockShareApi(options: MockShareApiOptions = {}): ShareApi {
  const ownerId = options.ownerId ?? 'u_1'
  const users = options.users ?? MOCK_USERS
  const store = new Map<string, DocMember[]>()
  if (options.seed !== undefined) {
    for (const [docId, list] of Object.entries(options.seed)) {
      store.set(docId, list.map((item) => ({ ...item })))
    }
  }

  return {
    async listMembers(docId: string): Promise<DocMember[]> {
      return (store.get(docId) ?? []).map((item) => ({ ...item }))
    },

    async setMember(docId: string, userId: string, role: MemberRole): Promise<DocMember> {
      if (role !== 'editor' && role !== 'viewer') throw new DocsApiError('invalid_request', 400)
      if (userId === ownerId) throw new DocsApiError('invalid_request', 400)
      const list = store.get(docId) ?? []
      const existing = list.find((item) => item.userId === userId)
      const displayName = existing?.displayName ?? users.find((user) => user.userId === userId)?.displayName
      const member: DocMember = {
        userId,
        role,
        ...(displayName != null ? { displayName } : {}),
      }
      store.set(
        docId,
        existing === undefined
          ? [...list, member]
          : list.map((item) => (item.userId === userId ? member : item)),
      )
      return { ...member }
    },

    async removeMember(docId: string, userId: string): Promise<boolean> {
      const list = store.get(docId) ?? []
      const next = list.filter((item) => item.userId !== userId)
      store.set(docId, next)
      return next.length !== list.length
    },

    async setAccess(_docId: string, access: AccessLevel): Promise<AccessLevel> {
      if (access !== 'private' && access !== 'read_all' && access !== 'edit_all') {
        throw new DocsApiError('invalid_request', 400)
      }
      return access
    },

    async searchUsers(q: string, limit = 20): Promise<ShareUser[]> {
      const needle = q.trim().toLowerCase()
      const matched = needle === ''
        ? users
        : users.filter((user) => (user.displayName ?? '').toLowerCase().includes(needle))
      return matched.slice(0, Math.max(0, Math.trunc(limit))).map((user) => ({ ...user }))
    },
  }
}
