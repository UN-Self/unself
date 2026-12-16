// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context } from 'hono';
import { z } from 'zod';

import { audit } from '../services/audit';
import {
  classifyProvisionerFailure,
  type ClassifiedProvisionerFailure,
} from '../services/provisioner-errors';
import { buildStoredCredential } from '../services/passwords';
import {
  configuredMailProvisioner,
  getMemberStatusTarget,
  listMembers,
  setMemberStatus,
  settleMemberMailStatus,
  type CreateMailProvisioner,
  type MemberStatus,
} from '../services/members';
import { readSession } from '../session';
import { findInviteActivationForInvite, invalidateInviteActivation, issueInviteActivation, supersedeOlderInviteActivations } from '../services/invite-activations';
import { hashOneTimeToken } from '../one-time-token';
import { configuredMailSender, deliverNotification, type CreateMailSender } from '../services/notifications';
import { runInBackground } from '../services/notification-background';
import type { Bindings } from '../index';

/** 挂载管理端成员域（/api/admin/members）。 */
export function registerMemberRoutes(
  app: Hono<{ Bindings: Bindings }>,
  createMailProvisioner: CreateMailProvisioner | undefined,
  createMailSender?: CreateMailSender,
): void {
  /** 成员全量列表；邮箱是否存在由前端结合实例形态显示状态。 */
  app.get('/api/admin/members', async (c) => c.json(await listMembers(c.env.CORE_DB)));

  app.post('/api/admin/members/:id/disable', (c) =>
    updateMemberStatus(c, c.req.param('id'), 'disabled', createMailProvisioner),
  );
  app.post('/api/admin/members/:id/enable', (c) =>
    updateMemberStatus(c, c.req.param('id'), 'active', createMailProvisioner),
  );

  /**
   * 手动重置内置登录密码（issue-A，决策 29：忘记密码 = 管理员手动重置，无邮件实例唯一恢复路径）。
   * 仅内置用户（有 builtin_credentials 行）可重置；OIDC 用户密码在身份源，409 人话。
   */
  app.post('/api/admin/members/:id/reset-password', async (c) => {
    const db = c.env.CORE_DB;
    const memberId = c.req.param('id');
    const body = RESET_PASSWORD_SCHEMA.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json({ error: '凭据格式不正确' }, 400);
    }
    const row = await db
      .prepare(
        'SELECT u.id AS user_id, bc.user_id AS builtin_id FROM users u LEFT JOIN builtin_credentials bc ON bc.user_id = u.id WHERE u.id = ?',
      )
      .bind(memberId)
      .first<{ user_id: string; builtin_id: string | null }>();
    if (!row) {
      return c.json({ error: 'member not found' }, 404);
    }
    if (row.builtin_id === null) {
      return c.json({ error: '该成员无内置登录' }, 409);
    }
    await db
      .prepare('UPDATE builtin_credentials SET password_hash = ? WHERE user_id = ?')
      .bind(await buildStoredCredential(body.data.salt, body.data.proof), memberId)
      .run();
    await audit(db, (await readSession(c))!.uid, 'member_password_reset', memberId);
    return c.json({ ok: true });
  });
  /**
   * 重发激活链接（#152 改造）：后台尽力投递 + 投递成功才作废旧链接。
   *
   * 与旧实现的区别（旧：先作废旧令牌 → 再同步发信 → 失败 502）：
   * - 先签新令牌（不动旧令牌），响应立刻返回（有 executionCtx 时投递挂 waitUntil，#134 同口径）；
   * - 后台投递**成功后**才作废旧令牌：发信失败时旧链接原样可用，不会出现
   *   「旧链接被毁、新链接锁在发不出的邮件里」（D1 曾实锤 qweq 此状态）；
   * - 投递失败/未装配：作废本次未送达的新令牌，旧链接保留；不再用 502 表达投递失败。
   *
   * 并发（双击/双标签、链式读到上一未投递令牌）：投递成功后按 **rowid（签发顺序）** 作废所有更早的未用令牌
   * （`supersedeOlderInviteActivations`）——较新签发者最终获胜，与完成顺序无关；较新者失败时只作废自己，
   * 较早的成功者仍然有效。失败重发写入的作废占位行由选择侧跳过（`findInviteActivationForInvite`），
   * 不会遮住仍未用的旧链接——这是「失败后重试必须 200」的关键。
   *
   * 防账号枚举：不存在与存在但非 builtin 的成员同回 404 { error: 'member not found' }，不区分。
   */
  app.post('/api/admin/members/:id/resend-activation', async (c) => {
    const db = c.env.CORE_DB;
    const memberId = c.req.param('id');
    const member = await db.prepare('SELECT id, issuer, status, personal_email FROM users WHERE id = ?').bind(memberId).first<{ id: string; issuer: string; status: string; personal_email: string | null }>();
    if (!member || member.issuer !== 'builtin') return c.json({ error: 'member not found' }, 404);
    if (member.status !== 'active') return c.json({ error: 'resend activation failed', detail: '成员当前未启用，无法重发激活邮件' }, 409);
    const invite = await db.prepare("SELECT token_hash, personal_email FROM invites WHERE status = 'approved' AND lower(personal_email) = lower(?) LIMIT 1").bind(member.personal_email ?? '').first<{ token_hash: string; personal_email: string }>();
    if (!invite) return c.json({ error: 'resend activation failed', detail: '该成员没有已批准的邀请，无法重发激活邮件' }, 409);
    const activation = await findInviteActivationForInvite(db, invite.token_hash);
    // used_at 非空＝链接已消费或被刷新作废：已激活或需本人在邀请页重新获取，管理员重发无从下手。
    if (!activation || activation.used_at !== null) return c.json({ error: 'resend activation failed', detail: '该成员没有待使用的激活链接（可能已激活），无需重发；如链接失效请让其从邀请页重新获取' }, 409);

    const actorId = (await readSession(c))!.uid;
    const sender = await configuredMailSender(db, createMailSender);
    // 先签新令牌、旧令牌原样保留：这封邮件发不出去时旧链接仍然可用。
    const newToken = await issueInviteActivation(db, invite.token_hash, activation.email);
    const activateUrl = new URL(c.req.url).origin + '/activate/' + newToken;
    await runInBackground(c, async () => {
      const result = await deliverNotification(db, sender, 'account_ready', { email: activation.email, activateUrl }, { invitedEmail: invite.personal_email });
      const sent = result?.email === 'sent';
      // 作废本不该留下的令牌：投递失败时是新令牌（从未送达），并发输家时是它自己的令牌（已退位）。
      const newTokenHash = await hashOneTimeToken(newToken);
      if (!sent) {
        await invalidateInviteActivation(db, newTokenHash);
        await audit(db, actorId, 'activation_resend_failed', memberId);
        return;
      }
      // 成功后取代所有更早的未用令牌（含本次读到的那条）；按 rowid 定序，并发较新签发者最终获胜。
      await supersedeOlderInviteActivations(db, invite.token_hash, newTokenHash);
      await audit(db, actorId, 'activation_resent', memberId);
    });
    return c.json({ ok: true });
  });
}

/** 重置密码 body（issue-A + pk1）：盐/R 均为管理员浏览器客户端生成（决策 35）。 */
const RESET_PASSWORD_SCHEMA = z.object({
  salt: z.string().regex(/^[A-Za-z0-9+/]{22}==$/, '凭据格式不正确'),
  proof: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, '凭据格式不正确'),
});

/** 状态翻转、可选邮件账户联动和审计属于同一成员生命周期动作。 */
async function updateMemberStatus(
  c: Context<{ Bindings: Bindings }>,
  memberId: string,
  status: MemberStatus,
  createMailProvisioner: CreateMailProvisioner | undefined,
): Promise<Response> {
  const db = c.env.CORE_DB;
  const target = await getMemberStatusTarget(db, memberId);
  if (!target) {
    return c.json({ error: 'member not found' }, 404);
  }
  const provisioner =
    target.email !== null ? await configuredMailProvisioner(db, createMailProvisioner) : null;

  // 需要联动邮箱（有 email 且实例配了开户，#385）：邮箱请求与本地状态更新同时发出、互不等待。
  // 本地一落库就响应（mail_status=pending）——成员立即无法登录，管理员不用等邮件服务器（超时上限 10s）；
  // 邮箱请求在后台跑完再结算成 ok / failed，成员列表刷新即可见（failed =「邮件未成功」）。
  const mailAddress = target.email;
  const mailProvisioner = provisioner;
  if (mailAddress !== null && mailProvisioner !== null) {
    // 邮箱请求先发出（不 await），结果映射也在同一 tick 完成：中间不隔任何 await，
    // 否则适配器快速失败时这个 rejection 会先成为 unhandled，再被「异步补挂」处理。
    const callMail =
      status === 'disabled'
        ? () => mailProvisioner.disableAccount({ email: mailAddress })
        : () => mailProvisioner.enableAccount({ email: mailAddress });
    const mailRequest = Promise.resolve()
      .then(callMail)
      .then(
        () => ({ ok: true as const, error: undefined }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const member = await setMemberStatus(db, memberId, status, 'pending');
    if (!member) {
      return c.json({ error: 'member not found' }, 404);
    }
    const actorId = (await readSession(c))!.uid;
    await audit(
      db,
      actorId,
      status === 'disabled' ? 'member_disabled' : 'member_enabled',
      member.id,
    );

    void (async () => {
      const result = await mailRequest;
      if (result.ok) {
        await settleMemberMailStatus(db, memberId, status, 'ok');
        return;
      }
      // 邮件失败不让成员动作回 5xx：本地状态已生效，按错误轴归类写结构化失败审计
      // （member_disable_failed / member_enable_failed），由成员列表标「邮件未成功」提醒管理员
      // 自己去邮局后台处理；不做后台重试或定期对账（#385 口径）。
      const failure = classifyProvisionerFailure(result.error, mailAddress);
      await settleMemberMailStatus(db, memberId, status, 'failed');
      await audit(
        db,
        actorId,
        status === 'disabled' ? 'member_disable_failed' : 'member_enable_failed',
        memberSyncFailureTarget(mailAddress, failure, result.error),
      );
    })();
    return c.json({ id: member.id, status: member.status, mail_status: member.mail_status });
  }

  // 无 email 或未配置开户：无需联动，状态列写 null，不构建/调用 provisioner。
  const member = await setMemberStatus(db, memberId, status, null);
  if (!member) {
    return c.json({ error: 'member not found' }, 404);
  }
  const actorId = (await readSession(c))!.uid;
  await audit(
    db,
    actorId,
    status === 'disabled' ? 'member_disabled' : 'member_enabled',
    member.id,
  );
  return c.json({ id: member.id, status: member.status, mail_status: null });
}

/**
 * 联动失败审计的 target（#188 S5）：目标邮箱 + 分类映射 + 原始原因（人话外壳归 HTTP 响应体）。
 * 只进 audit_log，不改任何签名/表结构。
 */
function memberSyncFailureTarget(
  email: string,
  failure: ClassifiedProvisionerFailure,
  error: unknown,
): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `${email}（HTTP ${failure.status}）：${reason}`;
}
