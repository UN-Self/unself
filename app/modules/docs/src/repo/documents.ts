// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 文档仓储层（#358 T2）：docs_documents 的创建 / 查询 / 列表 / 更新 / 软删除。
 *
 * 并发口径（§5）：保存必须带 baseVersion，落库是单条
 * `UPDATE ... WHERE id = ? AND version = ? AND deleted_at IS NULL`；
 * 影响 0 行即「版本过期」或「已被软删」——前者把服务端当前内容一并回给调用方（409 体）。
 * 不读后写、不开事务：D1 单写者 + 单语句原子性足够，版本号在 UPDATE 内自增，天然严格递增。
 *
 * 软删语义：deleted_at 非空即不可见（查询/列表/更新都带 `deleted_at IS NULL`）。
 * 仓储层只负责数据，不做鉴权——裁决由 documents.ts 在调用本层之前完成（角色值由 findAccess 读出）。
 * 列表可见性按 docs_documents.access（#448 D15）：private 仅 owner / 成员行，read_all / edit_all 全员可见。
 *
 * 类型依赖：D1 的最小结构化类型在 ../d1.ts（与迁移执行器共用），
 * 真实 D1Database / D1PreparedStatement 结构兼容，可直接传。
 */
import type { D1Like } from '../d1';
import { utcNowText } from '../sql-time';
import type { Role } from '../auth/policy';

/** 落库行（snake_case，与基线迁移列名一一对应）。 */
export interface DocumentRow {
  id: string;
  title: string;
  content: string;
  owner_id: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** 对外形状（camelCase）：REST 层直接 JSON 化，不把列名泄漏给前端。 */
export interface Document {
  id: string;
  title: string;
  content: string;
  ownerId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

const DOCUMENT_COLUMNS = ['id', 'title', 'content', 'owner_id', 'version', 'created_at', 'updated_at', 'deleted_at'] as const;
const DOCUMENT_COLUMNS_SQL = DOCUMENT_COLUMNS.join(', ');

function toDocument(row: DocumentRow): Document {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    ownerId: row.owner_id,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toDocumentWithRole(row: DocumentRow & { role: Role }): DocumentWithRole {
  return { ...toDocument(row), role: row.role };
}

export interface CreateDocumentInput {
  ownerId: string;
  title: string;
  content?: string;
  /** 仅测试/导入用；正常路径由仓储层生成。 */
  id?: string;
}

/** 创建文档：版本从 1 起，owner 只写 owner_id（成员表不落 owner 行）。 */
export async function createDocument(db: D1Like, input: CreateDocumentInput): Promise<Document> {
  const id = input.id ?? `d_${crypto.randomUUID().replace(/-/g, '')}`;
  const row = await db
    .prepare(
      `INSERT INTO docs_documents (id, title, content, owner_id, access)
       VALUES (?, ?, ?, ?, 'private')
       RETURNING ${DOCUMENT_COLUMNS_SQL}`,
    )
    .bind(id, input.title, input.content ?? '', input.ownerId)
    .first<DocumentRow>();
  if (row === null) {
    throw new Error('createDocument: INSERT RETURNING 没有回行');
  }
  return toDocument(row);
}

/** 按 id 取未删文档；不存在或已软删统一 null（调用方回 404，不泄露存在性）。 */
export async function getDocument(db: D1Like, id: string): Promise<Document | null> {
  const row = await db
    .prepare(`SELECT ${DOCUMENT_COLUMNS_SQL} FROM docs_documents WHERE id = ? AND deleted_at IS NULL`)
    .bind(id)
    .first<DocumentRow>();
  return row === null ? null : toDocument(row);
}

/** 调用者相对某份文档的身份：owner 命中即 owner，否则看成员表取值（交给 resolveRole 裁决）。 */
export interface DocumentAccess {
  ownerId: string;
  memberRole: string | null;
  /** 文档级共享面（private / read_all / edit_all）；老行/异常值为 null，按 private 处理。 */
  access: string | null;
}

/**
 * 读裁决要的两个值（#358 §5）。文档不存在或已软删统一 null（调用方回 404，不泄露存在性）。
 * 成员行按「这份文档 + 这个用户」左连，一次查询拿齐，不读整份文档内容。
 */
export async function findAccess(db: D1Like, id: string, userId: string): Promise<DocumentAccess | null> {
  const row = await db
    .prepare(
      `SELECT d.owner_id, d.access, m.role AS member_role
         FROM docs_documents d
         LEFT JOIN docs_document_members m ON m.doc_id = d.id AND m.user_id = ?
        WHERE d.id = ? AND d.deleted_at IS NULL`,
    )
    .bind(userId, id)
    .first<Pick<DocumentRow, 'owner_id'> & { access: string | null; member_role: string | null }>();
  return row === null ? null : { ownerId: row.owner_id, memberRole: row.member_role, access: row.access };
}

/** 对外文档形状 + 调用者的角色（前端按它决定删除按钮、只读态；权限仍由服务端裁决）。 */
export type DocumentWithRole = Document & { role: Role };

export interface ListDocumentsOptions {
  limit?: number;
  offset?: number;
}

export interface DocumentPage {
  items: DocumentWithRole[];
  /** 排在 limit 之外还有没有下一条：多取一条探测，前端不用猜「满页 = 还有」。 */
  hasMore: boolean;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/**
 * 列表：未删、按 updated_at 倒序，offset 分页。
 * 可见性按 docs_documents.access（#448 D15）：
 * - private：仅 owner 与有成员行的用户可见；
 * - read_all / edit_all：全体已认证用户可见。
 * 角色：owner_id 命中 → owner；成员行（editor / viewer）→ 该行角色；
 * 否则 access=edit_all → editor、read_all → viewer。
 * 成员表脏值不参与可见性与角色（fail-closed），库层 CHECK 也挡住写入。
 * limit 收口在 1..100 防止前端一次拉全库。
 */
export async function listDocuments(
  db: D1Like,
  userId: string,
  options: ListDocumentsOptions = {},
): Promise<DocumentPage> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
  const { results } = await db
    .prepare(
      `SELECT ${DOCUMENT_COLUMNS.map((column) => `d.${column}`).join(', ')},
              CASE
                WHEN d.owner_id = ? THEN 'owner'
                WHEN m.role IN ('editor', 'viewer') THEN m.role
                WHEN d.access = 'edit_all' THEN 'editor'
                ELSE 'viewer'
              END AS role
         FROM docs_documents d
         LEFT JOIN docs_document_members m ON m.doc_id = d.id AND m.user_id = ?
        WHERE d.deleted_at IS NULL
          AND (
            d.owner_id = ?
            OR m.role IN ('editor', 'viewer')
            OR d.access IN ('read_all', 'edit_all')
          )
        ORDER BY d.updated_at DESC, d.id DESC
        LIMIT ? OFFSET ?`,
    )
    // 绑定顺序 = SQL 里 ? 出现顺序：CASE owner → JOIN user_id → WHERE owner → LIMIT → OFFSET
    .bind(userId, userId, userId, limit + 1, offset)
    .all<DocumentRow & { role: Role }>();
  return {
    items: results.slice(0, limit).map(toDocumentWithRole),
    hasMore: results.length > limit,
  };
}

export interface UpdateDocumentInput {
  id: string;
  /** 前端读到的版本号；与服务端不一致即冲突。 */
  baseVersion: number;
  title?: string;
  content?: string;
}

/**
 * 更新结果：
 * - ok：成功，返回自增后的新版本
 * - conflict：版本过期，附服务端当前内容（409 响应体，前端给「覆盖 / 重载 / 取消」）
 * - not_found：文档不存在或已软删
 */
export type UpdateDocumentResult =
  | { status: 'ok'; document: Document }
  | { status: 'conflict'; current: Document }
  | { status: 'not_found' };

/**
 * 保存：单条原子 UPDATE + version 守卫。
 * title/content 用 COALESCE 表达「本次没传就保留原值」，避免拼接动态 SQL。
 */
export async function updateDocument(db: D1Like, input: UpdateDocumentInput): Promise<UpdateDocumentResult> {
  const row = await db
    .prepare(
      `UPDATE docs_documents
          SET title = COALESCE(?, title),
              content = COALESCE(?, content),
              version = version + 1,
              updated_at = ?
        WHERE id = ? AND version = ? AND deleted_at IS NULL
        RETURNING ${DOCUMENT_COLUMNS_SQL}`,
    )
    .bind(input.title ?? null, input.content ?? null, utcNowText(), input.id, input.baseVersion)
    .first<DocumentRow>();
  if (row !== null) {
    return { status: 'ok', document: toDocument(row) };
  }

  const current = await db
    .prepare(`SELECT ${DOCUMENT_COLUMNS_SQL} FROM docs_documents WHERE id = ? AND deleted_at IS NULL`)
    .bind(input.id)
    .first<DocumentRow>();
  return current === null
    ? { status: 'not_found' }
    : { status: 'conflict', current: toDocument(current) };
}

/** 软删：只打 deleted_at，行保留；重复删除返回 false（幂等，不报错）。 */
export async function softDeleteDocument(db: D1Like, id: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE docs_documents SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`)
    .bind(utcNowText(), id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** core 用户资料输入（docs_users 按 profileRevision 单调同步，旧 revision 不覆盖）。 */
export interface CoreProfile {
  userId: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  profileRevision: number;
}

/**
 * 同步用户目录：同一 user_id 只接受更新的 profile_revision。
 * 旧 revision 不覆盖（ON CONFLICT ... WHERE excluded.profile_revision > docs_users.profile_revision，
 * 两方言都认表名限定形式）。
 */
export async function touchCoreProfile(db: D1Like, profile: CoreProfile): Promise<void> {
  await db
    .prepare(
      `INSERT INTO docs_users (user_id, display_name, avatar_url, profile_revision, touched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         display_name = excluded.display_name,
         avatar_url = excluded.avatar_url,
         profile_revision = excluded.profile_revision,
         touched_at = excluded.touched_at
       WHERE excluded.profile_revision > docs_users.profile_revision`,
    )
    .bind(
      profile.userId,
      profile.displayName ?? null,
      profile.avatarUrl ?? null,
      profile.profileRevision,
      utcNowText(),
    )
    .run();
}

/** 评论对外形状（camelCase；软删行保留占位，body 由业务层置空）。 */
export interface DocumentComment {
  id: string;
  docId: string;
  authorId: string;
  authorName: string | null;
  body: string;
  createdAt: string;
  deletedAt: string | null;
}

interface CommentRow {
  id: string;
  doc_id: string;
  author_id: string;
  author_name: string | null;
  body: string;
  created_at: string;
  deleted_at: string | null;
}

const COMMENT_SELECT_SQL = `SELECT c.id, c.doc_id, c.author_id, u.display_name AS author_name,
       c.body, c.created_at, c.deleted_at
  FROM docs_document_comments c
  LEFT JOIN docs_users u ON u.user_id = c.author_id`;

function toComment(row: CommentRow): DocumentComment {
  return {
    id: row.id,
    docId: row.doc_id,
    authorId: row.author_id,
    authorName: row.author_name,
    body: row.deleted_at === null ? row.body : '',
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  };
}

/** 按文档列评论：created_at 升序，软删行保留（占位由 deletedAt 标记）。 */
export async function listComments(db: D1Like, docId: string): Promise<DocumentComment[]> {
  const { results } = await db
    .prepare(`${COMMENT_SELECT_SQL} WHERE c.doc_id = ? ORDER BY c.created_at ASC, c.id ASC`)
    .bind(docId)
    .all<CommentRow>();
  return results.map(toComment);
}

/** 发表评论：返回落库行（含作者展示名）。 */
export async function createComment(
  db: D1Like,
  input: { docId: string; authorId: string; body: string },
): Promise<DocumentComment> {
  const id = `c_${crypto.randomUUID().replace(/-/g, '')}`;
  await db
    .prepare('INSERT INTO docs_document_comments (id, doc_id, author_id, body) VALUES (?, ?, ?, ?)')
    .bind(id, input.docId, input.authorId, input.body)
    .run();
  const row = await db.prepare(`${COMMENT_SELECT_SQL} WHERE c.id = ?`).bind(id).first<CommentRow>();
  if (row === null) throw new Error('createComment: INSERT 后没有回行');
  return toComment(row);
}

/** 按 id 取评论（限定所属文档；已软删也返回，供权限与幂等判断）。 */
export async function getComment(db: D1Like, docId: string, commentId: string): Promise<DocumentComment | null> {
  const row = await db
    .prepare(`${COMMENT_SELECT_SQL} WHERE c.id = ? AND c.doc_id = ?`)
    .bind(commentId, docId)
    .first<CommentRow>();
  return row === null ? null : toComment(row);
}

/** 软删评论：只打 deleted_at；已删/不存在返回 false。 */
export async function softDeleteComment(db: D1Like, docId: string, commentId: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE docs_document_comments SET deleted_at = ?
        WHERE id = ? AND doc_id = ? AND deleted_at IS NULL`,
    )
    .bind(utcNowText(), commentId, docId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** 成员行对外形状。 */
export interface DocumentMember {
  userId: string;
  role: string;
}

/** 列出文档成员（不含 owner，owner 由 docs_documents.owner_id 判定）。 */
export async function listMembers(db: D1Like, docId: string): Promise<DocumentMember[]> {
  const { results } = await db
    .prepare('SELECT user_id, role FROM docs_document_members WHERE doc_id = ? ORDER BY user_id ASC')
    .bind(docId)
    .all<{ user_id: string; role: string }>();
  return results.map((row) => ({ userId: row.user_id, role: row.role }));
}

/** 新增或改成员角色（仅 editor / viewer，由调用方与 CHECK 共同保证）。 */
export async function upsertMember(
  db: D1Like,
  input: { docId: string; userId: string; role: 'editor' | 'viewer' },
): Promise<DocumentMember> {
  await db
    .prepare(
      `INSERT INTO docs_document_members (doc_id, user_id, role) VALUES (?, ?, ?)
       ON CONFLICT(doc_id, user_id) DO UPDATE SET role = excluded.role`,
    )
    .bind(input.docId, input.userId, input.role)
    .run();
  return { userId: input.userId, role: input.role };
}

/** 移除成员行；不存在也返回 false（调用方按幂等成功处理）。 */
export async function removeMember(db: D1Like, docId: string, userId: string): Promise<boolean> {
  const result = await db
    .prepare('DELETE FROM docs_document_members WHERE doc_id = ? AND user_id = ?')
    .bind(docId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** 更新文档级共享面；文档不存在/已删返回 false。 */
export async function updateDocumentAccess(
  db: D1Like,
  id: string,
  access: 'private' | 'read_all' | 'edit_all',
): Promise<boolean> {
  const result = await db
    .prepare('UPDATE docs_documents SET access = ? WHERE id = ? AND deleted_at IS NULL')
    .bind(access, id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** 目录查询对外形状（camelCase）。 */
export interface UserDirectoryEntry {
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface SearchUsersInput {
  q?: string;
  limit?: number;
}

const DEFAULT_USER_SEARCH_LIMIT = 20;
const MAX_USER_SEARCH_LIMIT = 100;

/**
 * 按 display_name 模糊搜（q 非空时 `%` 用两方言都认的 `||` 拼通配）。
 * 只回 userId / displayName / avatarUrl；按 display_name 升序。
 */
export async function searchUsers(db: D1Like, input: SearchUsersInput = {}): Promise<UserDirectoryEntry[]> {
  const q = input.q ?? '';
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? DEFAULT_USER_SEARCH_LIMIT), 1),
    MAX_USER_SEARCH_LIMIT,
  );
  const sql =
    q === ''
      ? `SELECT user_id, display_name, avatar_url
           FROM docs_users
          ORDER BY display_name
          LIMIT ?`
      : `SELECT user_id, display_name, avatar_url
           FROM docs_users
          WHERE display_name LIKE '%' || ? || '%'
          ORDER BY display_name
          LIMIT ?`;
  const statement = db.prepare(sql);
  const bound = q === '' ? statement.bind(limit) : statement.bind(q, limit);
  const { results } = await bound.all<{
    user_id: string;
    display_name: string | null;
    avatar_url: string | null;
  }>();
  return results.map((row) => ({
    userId: row.user_id,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
  }));
}
