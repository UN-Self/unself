// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 文档接口的业务体（issue #358 · D5）：五个端点各自的「校验 → 查角色 → 裁决 → 仓储」。
 *
 * 每条流程的顺序固定，端点不得自行调换：
 *   认证（app.ts 先做）→ 校验请求体 → findAccess 读角色 → decide 裁决 → 仓储调用。
 * 请求体先校验是因为它只反映调用方自己发了什么，不泄露任何文档的存在性；
 * 裁决在仓储之前，是因为仓储层不做鉴权。
 *
 * 裁决语义沿用 auth/policy.ts 的定案：owner > 成员行 > access > null；
 * 不存在 / 已软删 / 非成员一律 404，成员但角色不够 403。
 * 列表不裁决——SQL 本身按 access 过滤（private 仅 owner / 成员行，read_all / edit_all 全员可见）。
 *
 * 返回的是「结果」不是 Response：状态码与错误体的对应只留在 app.ts 一处（词表在 errors.ts）。
 */
import type { D1Like } from './d1';
import { ERROR_CODES, type ErrorCode } from './errors';
import { ACCESS_LEVELS, decide, resolveRole, type Action, type AccessLevel, type Role } from './auth/policy';
import {
  createComment,
  createDocument,
  findAccess,
  getComment,
  getDocument,
  listComments,
  listDocuments,
  listMembers,
  removeMember,
  searchUsers,
  softDeleteComment,
  softDeleteDocument,
  updateDocument,
  updateDocumentAccess,
  upsertMember,
  type Document,
  type DocumentComment,
  type DocumentMember,
  type DocumentWithRole,
  type UserDirectoryEntry,
} from './repo/documents';

/** 标题上限（字符数）。 */
export const TITLE_MAX_LENGTH = 200;
/** 列表默认每页条数（与仓储层默认值一致）。 */
const DEFAULT_LIST_LIMIT = 50;
/** 正文上限（UTF-8 字节数）。 */
export const CONTENT_MAX_BYTES = 1024 * 1024;
/** 评论正文上限（字符数，trim 后）。 */
export const COMMENT_MAX_LENGTH = 4000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 失败：交给 app.ts 翻成状态码 + `{ error }`。 */
export type Failure = { ok: false; code: ErrorCode };

/** 保存冲突：409，体里带服务端当前文档（含调用者角色）。 */
export type Conflict = { ok: false; code: typeof ERROR_CODES.versionConflict; current: DocumentWithRole };

export type DocumentFailure = Failure | Conflict;

/** 幂等新建冲突：同 id 已被另一 owner 占用。词表里没有专用 409 码，沿用 invalid_request（不新增码）。 */
export type CreateDocumentFailure =
  | Failure
  | { ok: false; code: typeof ERROR_CODES.invalidRequest; conflict: true };

function fail(code: ErrorCode): Failure {
  return { ok: false, code };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 标题：必须是字符串，不超过 200 字符。空串放行（编辑器清空标题时不应被拒保存）。 */
function validTitle(value: unknown): value is string {
  return typeof value === 'string' && value.length <= TITLE_MAX_LENGTH;
}

/** 正文：必须是字符串，UTF-8 不超过 1MB。 */
function validContent(value: unknown): value is string {
  return typeof value === 'string' && new TextEncoder().encode(value).length <= CONTENT_MAX_BYTES;
}

function listLimitOrOffset(raw: string | null | undefined, fallback: number): number {
  const parsed = Number(raw ?? fallback);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

/**
 * POST /api/docs：新建，调用者即 owner（成员表不落 owner 行）。
 * 可选客户端 id（uuid）幂等：同 id 同 owner 回现有行（200，不覆盖内容），
 * 同 id 不同 owner 回 409，不存在走正常新建（201）。
 */
export async function createDocumentAction(
  db: D1Like,
  userId: string,
  body: unknown,
): Promise<{ ok: true; created: boolean; document: DocumentWithRole } | CreateDocumentFailure> {
  if (!isRecord(body) || !validTitle(body.title) || !validContent(body.content ?? '')) {
    return fail(ERROR_CODES.invalidRequest);
  }
  let id: string | undefined;
  if (body.id !== undefined) {
    if (typeof body.id !== 'string' || !UUID_RE.test(body.id)) {
      return fail(ERROR_CODES.invalidRequest);
    }
    id = body.id;
  }
  if (id !== undefined) {
    const existing = await getDocument(db, id);
    if (existing !== null) {
      if (existing.ownerId === userId) {
        return { ok: true, created: false, document: { ...existing, role: 'owner' as const } };
      }
      // 词表无专用 409 码：用 invalid_request + HTTP 409（app.ts 翻译），不伪装 version_conflict。
      return { ok: false, code: ERROR_CODES.invalidRequest, conflict: true };
    }
  }
  const document = await createDocument(db, {
    ownerId: userId,
    id,
    title: body.title,
    content: typeof body.content === 'string' ? body.content : undefined,
  });
  return { ok: true, created: true, document: { ...document, role: 'owner' as const } };
}

/** GET /api/docs：按 access 可见的未删除文档，offset 分页。limit/offset 不是数字时取默认值。 */
export async function listDocumentsAction(db: D1Like, userId: string, query: URLSearchParams) {
  return {
    ok: true,
    page: await listDocuments(db, userId, {
      limit: listLimitOrOffset(query.get('limit'), DEFAULT_LIST_LIMIT),
      offset: listLimitOrOffset(query.get('offset'), 0),
    }),
  };
}

/** 读角色并裁决；不允许时给出该回的错误码。 */
async function authorize(
  db: D1Like,
  id: string,
  userId: string,
  action: Action,
): Promise<Failure | { ok: true; role: Role }> {
  const access = await findAccess(db, id, userId);
  const role = access === null
    ? null
    : resolveRole({ ownerId: access.ownerId, userId, memberRole: access.memberRole, access: access.access });
  const decision = decide(role, action);
  if (!decision.allow) return fail(decision.status === 404 ? ERROR_CODES.notFound : ERROR_CODES.forbidden);
  return { ok: true, role: role as Role };
}

/** GET /api/docs/:id：所有成员可读。 */
export async function getDocumentAction(
  db: D1Like,
  id: string,
  userId: string,
): Promise<{ ok: true; document: DocumentWithRole } | Failure> {
  const grant = await authorize(db, id, userId, 'read');
  if (!grant.ok) return grant;
  const document: Document | null = await getDocument(db, id);
  // 裁决后到读取前被软删：与不存在同码
  return document === null ? fail(ERROR_CODES.notFound) : { ok: true, document: { ...document, role: grant.role } };
}

/** PUT /api/docs/:id：owner / editor 可写；baseVersion 过期回 409 + 服务端当前文档。 */
export async function saveDocumentAction(
  db: D1Like,
  id: string,
  userId: string,
  body: unknown,
): Promise<{ ok: true; document: DocumentWithRole } | DocumentFailure> {
  if (!isRecord(body) || !Number.isInteger(body.baseVersion) || (body.baseVersion as number) < 1) {
    return fail(ERROR_CODES.invalidRequest);
  }
  const hasTitle = body.title !== undefined;
  const hasContent = body.content !== undefined;
  if ((!hasTitle && !hasContent) || (hasTitle && !validTitle(body.title)) || (hasContent && !validContent(body.content))) {
    return fail(ERROR_CODES.invalidRequest);
  }
  const grant = await authorize(db, id, userId, 'write');
  if (!grant.ok) return grant;
  const result = await updateDocument(db, {
    id,
    baseVersion: body.baseVersion as number,
    title: hasTitle ? (body.title as string) : undefined,
    content: hasContent ? (body.content as string) : undefined,
  });
  if (result.status === 'ok') return { ok: true, document: { ...result.document, role: grant.role } };
  if (result.status === 'conflict') {
    return { ok: false, code: ERROR_CODES.versionConflict, current: { ...result.current, role: grant.role } };
  }
  return fail(ERROR_CODES.notFound);
}

/** DELETE /api/docs/:id：owner 专属；软删。 */
export async function deleteDocumentAction(db: D1Like, id: string, userId: string): Promise<{ ok: true } | Failure> {
  const grant = await authorize(db, id, userId, 'delete');
  if (!grant.ok) return grant;
  // 裁决时还在、落库时已被删：对调用者与「不存在」无差别
  return (await softDeleteDocument(db, id)) ? { ok: true } : fail(ERROR_CODES.notFound);
}

/** GET /api/docs/:id/comments：能读即可；按 created_at 升序，软删行带 deletedAt 占位。 */
export async function listCommentsAction(
  db: D1Like,
  id: string,
  userId: string,
): Promise<{ ok: true; items: DocumentComment[] } | Failure> {
  const grant = await authorize(db, id, userId, 'read');
  if (!grant.ok) return grant;
  return { ok: true, items: await listComments(db, id) };
}

/** POST /api/docs/:id/comments：能读即可（viewer 可评论）；空或超长回 invalid_request。 */
export async function createCommentAction(
  db: D1Like,
  id: string,
  userId: string,
  body: unknown,
): Promise<{ ok: true; comment: DocumentComment } | Failure> {
  if (!isRecord(body) || typeof body.body !== 'string') {
    return fail(ERROR_CODES.invalidRequest);
  }
  const text = body.body.trim();
  if (text === '' || text.length > COMMENT_MAX_LENGTH) {
    return fail(ERROR_CODES.invalidRequest);
  }
  const grant = await authorize(db, id, userId, 'read');
  if (!grant.ok) return grant;
  return { ok: true, comment: await createComment(db, { docId: id, authorId: userId, body: text }) };
}

/** DELETE /api/docs/:id/comments/:cid：评论作者或文档 owner；只打 deleted_at，不物理删。 */
export async function deleteCommentAction(
  db: D1Like,
  id: string,
  cid: string,
  userId: string,
): Promise<{ ok: true } | Failure> {
  const grant = await authorize(db, id, userId, 'read');
  if (!grant.ok) return grant;
  const comment = await getComment(db, id, cid);
  if (comment === null) return fail(ERROR_CODES.notFound);
  if (comment.authorId !== userId && grant.role !== 'owner') return fail(ERROR_CODES.forbidden);
  if (comment.deletedAt === null) await softDeleteComment(db, id, cid);
  return { ok: true };
}

/** GET /api/docs/:id/members：仅 owner。 */
export async function listMembersAction(
  db: D1Like,
  id: string,
  userId: string,
): Promise<{ ok: true; members: DocumentMember[] } | Failure> {
  const grant = await authorize(db, id, userId, 'delete');
  if (!grant.ok) return grant;
  return { ok: true, members: await listMembers(db, id) };
}

/** PUT /api/docs/:id/members/:userId：仅 owner；角色只收 editor / viewer，owner 不能加自己。 */
export async function setMemberAction(
  db: D1Like,
  id: string,
  targetUserId: string,
  userId: string,
  body: unknown,
): Promise<{ ok: true; member: DocumentMember } | Failure> {
  const grant = await authorize(db, id, userId, 'delete');
  if (!grant.ok) return grant;
  if (!isRecord(body) || (body.role !== 'editor' && body.role !== 'viewer')) {
    return fail(ERROR_CODES.invalidRequest);
  }
  if (targetUserId === userId) return fail(ERROR_CODES.invalidRequest);
  return {
    ok: true,
    member: await upsertMember(db, { docId: id, userId: targetUserId, role: body.role }),
  };
}

/** DELETE /api/docs/:id/members/:userId：仅 owner；不存在也按幂等 200 处理。 */
export async function removeMemberAction(
  db: D1Like,
  id: string,
  targetUserId: string,
  userId: string,
): Promise<{ ok: true; removed: boolean } | Failure> {
  const grant = await authorize(db, id, userId, 'delete');
  if (!grant.ok) return grant;
  return { ok: true, removed: await removeMember(db, id, targetUserId) };
}

/** PUT /api/docs/:id/access：仅 owner；private / read_all / edit_all 三档。 */
export async function setAccessAction(
  db: D1Like,
  id: string,
  userId: string,
  body: unknown,
): Promise<{ ok: true; document: { id: string; access: AccessLevel } } | Failure> {
  const grant = await authorize(db, id, userId, 'delete');
  if (!grant.ok) return grant;
  if (!isRecord(body) || !ACCESS_LEVELS.includes(body.access as AccessLevel)) {
    return fail(ERROR_CODES.invalidRequest);
  }
  const access = body.access as AccessLevel;
  const updated = await updateDocumentAccess(db, id, access);
  return updated ? { ok: true, document: { id, access } } : fail(ERROR_CODES.notFound);
}

/** GET /api/users：目录搜索（任意已认证用户），只回 userId / displayName / avatarUrl。 */
export async function searchUsersAction(
  db: D1Like,
  query: URLSearchParams,
): Promise<{ ok: true; users: UserDirectoryEntry[] }> {
  const rawLimit = query.get('limit');
  const parsed = rawLimit === null || rawLimit === '' ? undefined : Number(rawLimit);
  const limit = parsed !== undefined && Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
  const users = await searchUsers(db, { q: query.get('q') ?? '', limit });
  return { ok: true, users };
}
