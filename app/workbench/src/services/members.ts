// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 成员域（列表/状态/会话访问权）。邮件配置读侧已归拢到 mail-config.ts（#340）：
 * 本文件只 re-export 邮件装配判定，保住 settings 路由等既有 import 路径不断。
 */

/**
 * 邮箱联动结果（#385）：null=无邮箱或未配置开户，无需联动；pending=邮箱请求已发出、结果未回；
 * ok=最近一次成功；failed=最近一次失败（成员本地状态已生效，等管理员去邮局后台处理）。
 */
export type MemberMailStatus = 'pending' | 'ok' | 'failed';

/** 管理端成员列表的数据库行。 */
export interface Member {
  id: string;
  display_name: string | null;
  email: string | null;
  status: MemberStatus;
  mail_status: MemberMailStatus | null;
  role: string;
  created_at: string;
}

/** M1 成员生命周期仅在 active 与 disabled 之间翻转。 */
export type MemberStatus = 'active' | 'disabled';

/** 当前会话仍有访问权所需的最小用户真值。 */
export interface MemberAccess {
  role: string;
  status: MemberStatus;
}

/** 已配置 mail 段时按其内容构建 provisioner（#49 注入口）；实现住在 mail-config.ts（#340）。 */
export type { CreateMailProvisioner } from './mail-config';

/** 列出实例全部成员；M1 团队规模不分页。 */
export async function listMembers(db: D1Database): Promise<Member[]> {
  const result = await db
    .prepare('SELECT id, display_name, email, status, mail_status, role, created_at FROM users')
    .all<Member>();
  return result.results;
}

/**
 * 成员目录（模块面 `/api/module-api/acl/members` 的数据源）。
 * 与 admin 的 listMembers 同一张表，差别只在投影：这里不给邮箱、状态、角色，
 * 也不列停用成员——模块只需要「能选到人」（id + 显示名 + 头像）。
 */
export interface DirectoryMember {
  id: string;
  displayName: string | null;
  avatarKey: string | null;
}

/** 停用成员不进目录；返回全部 active 成员——是否排除调用者自己由模块自行决定。 */
export async function listDirectoryMembers(
  db: D1Database,
  keyword = '',
): Promise<DirectoryMember[]> {
  const needle = keyword.trim().toLowerCase();
  const result = await db
    .prepare(
      `SELECT id, display_name, avatar_key FROM users
        WHERE status = 'active'
          AND (? = '' OR lower(COALESCE(display_name, '')) LIKE ?)
        ORDER BY lower(COALESCE(display_name, id))`,
    )
    .bind(needle, `%${needle}%`)
    .all<{ id: string; display_name: string | null; avatar_key: string | null }>();
  return result.results.map((row) => ({
    id: row.id,
    displayName: row.display_name,
    avatarKey: row.avatar_key,
  }));
}

/** 读取会话成员当前角色与状态，不信任 7 天 HMAC 会话内的旧权限。 */
export async function getMemberAccess(db: D1Database, userId: string): Promise<MemberAccess | null> {
  return db
    .prepare('SELECT role, status FROM users WHERE id = ?')
    .bind(userId)
    .first<MemberAccess>();
}

/** 读取待翻转成员的 id 与邮箱（#385：本地状态与邮箱联动并行前先拿目标邮箱）。 */
export async function getMemberStatusTarget(
  db: D1Database,
  userId: string,
): Promise<{ id: string; email: string | null } | null> {
  return db
    .prepare('SELECT id, email FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; email: string | null }>();
}

/**
 * 翻转成员状态并写入本次邮箱联动意图（#385）。
 * mailStatus 省略 = 只翻本地状态，mail_status 不动；null = 无需联动并清掉旧结果；
 * 'pending' = 邮箱请求已同时发出、结果未回（本地状态此刻已生效）。
 */
export async function setMemberStatus(
  db: D1Database,
  userId: string,
  status: MemberStatus,
  mailStatus?: MemberMailStatus | null,
): Promise<Pick<Member, 'id' | 'email' | 'status' | 'mail_status'> | null> {
  if (mailStatus === undefined) {
    return db
      .prepare('UPDATE users SET status = ? WHERE id = ? RETURNING id, email, status, mail_status')
      .bind(status, userId)
      .first<Pick<Member, 'id' | 'email' | 'status' | 'mail_status'>>();
  }
  return db
    .prepare(
      'UPDATE users SET status = ?, mail_status = ? WHERE id = ? RETURNING id, email, status, mail_status',
    )
    .bind(status, mailStatus, userId)
    .first<Pick<Member, 'id' | 'email' | 'status' | 'mail_status'>>();
}

/**
 * 只写回邮箱联动的最终结果（#385）：后台的邮箱请求跑完后调用。
 * 不碰 status——期间管理员可能又翻转过成员，那次翻转的本地状态不能被这里覆盖；
 * 仅当该成员仍处于「本次要联动的那一侧」时才落结果，否则留 pending 给下一次翻转去覆盖。
 */
export async function settleMemberMailStatus(
  db: D1Database,
  userId: string,
  status: MemberStatus,
  mailStatus: Exclude<MemberMailStatus, 'pending'>,
): Promise<void> {
  await db
    .prepare('UPDATE users SET mail_status = ? WHERE id = ? AND status = ? AND mail_status = ?')
    .bind(mailStatus, userId, status, 'pending')
    .run();
}

/**
 * 邮件读侧与装配判定（#340 归拢）：实现全部住在 mail-config.ts（唯一事实源）。
 * 这里按既有 import 路径再导出装配/读侧判定——activate.ts / invites.ts（configuredMailProvisioner /
 * isMailEnabled）、routes/profile.ts（readMailAccess）的消费代码一行都不用动；
 * parseMailSection 是段解析内部件，settings.ts 已直连 mail-config，不经此处再导出。
 */
export {
  configuredMailProvisioner,
  isMailEnabled,
  readMailAccess,
} from './mail-config';
