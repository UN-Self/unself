// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, Hono } from 'hono';
import { CreateAppPasswordInputSchema } from '@unself/contracts';
import type { MailProvisioner } from '@unself/contracts';

import type { Bindings, CoreApiDependencies } from '../index';
import type { SessionGuardVariables } from '../middleware/session-guard';
import { audit } from '../services/audit';
import { configuredMailProvisioner } from '../services/mail-config';
import { classifyProvisionerFailure } from '../services/provisioner-errors';

type AppPasswordContext = Context<{ Bindings: Bindings; Variables: SessionGuardVariables }>;

interface AppPasswordRuntime {
  db: D1Database;
  uid: string;
  email: string;
  provisioner: MailProvisioner;
}

/** 当前成员自助管理自己工作邮箱的应用密码；会话与成员状态由组合根守卫验证。 */
export function registerAppPasswordRoutes(
  app: Hono<{ Bindings: Bindings; Variables: SessionGuardVariables }>,
  dependencies: CoreApiDependencies,
): void {
  app.get('/api/me/app-password', async (c) => {
    const runtime = await resolveAppPasswordRuntime(c, dependencies);
    if (runtime instanceof Response) return runtime;
    const { provisioner, email } = runtime;
    try {
      const result = await provisioner.listAppPasswords({ email });
      return c.json(result);
    } catch (error) {
      const failure = classifyProvisionerFailure(error, email);
      return c.json({ error: failure.detail }, failure.status);
    }
  });

  app.post('/api/me/app-password', async (c) => {
    const runtime = await resolveAppPasswordRuntime(c, dependencies);
    if (runtime instanceof Response) return runtime;
    const body = CreateAppPasswordInputSchema.pick({ description: true }).safeParse(
      await c.req.json().catch(() => null),
    );
    if (!body.success) {
      return c.json({ error: '名称需为 1-60 个字符' }, 400);
    }
    const { provisioner, email, db, uid } = runtime;
    try {
      const created = await provisioner.createAppPassword({
        email,
        description: body.data.description,
      });
      await audit(db, uid, 'app_password_created', created.id);
      return c.json(created);
    } catch (error) {
      const failure = classifyProvisionerFailure(error, email);
      return c.json({ error: failure.detail }, failure.status);
    }
  });

  app.delete('/api/me/app-password/:id', async (c) => {
    const runtime = await resolveAppPasswordRuntime(c, dependencies);
    if (runtime instanceof Response) return runtime;
    const id = c.req.param('id') ?? '';
    if (id.trim().length === 0) {
      return c.json({ error: '应用密码 id 不能为空' }, 400);
    }
    const { provisioner, email, db, uid } = runtime;
    try {
      await provisioner.deleteAppPassword({ email, id });
      await audit(db, uid, 'app_password_deleted', id);
      return c.json({ ok: true });
    } catch (error) {
      const failure = classifyProvisionerFailure(error, email);
      return c.json({ error: failure.detail }, failure.status);
    }
  });
}

/**
 * 三个端点共用的前置校验：当前成员的邮箱、邮件轴装配与工厂构造失败归类。
 * 成功返回运行时依赖；失败直接返回已构造好的错误响应。
 */
async function resolveAppPasswordRuntime(
  c: AppPasswordContext,
  dependencies: CoreApiDependencies,
): Promise<AppPasswordRuntime | Response> {
  const db = c.env.CORE_DB;
  const uid = c.get('session').uid;
  const row = await db
    .prepare('SELECT email FROM users WHERE id = ?')
    .bind(uid)
    .first<{ email: string | null }>();
  const email = row?.email ?? null;
  if (!email) {
    return c.json({ error: '你还没有工作邮箱' }, 404);
  }
  let provisioner: MailProvisioner | null;
  try {
    provisioner = await configuredMailProvisioner(db, dependencies.createMailProvisioner);
  } catch (error) {
    const failure = classifyProvisionerFailure(error, email);
    return c.json({ error: failure.detail }, failure.status);
  }
  if (!provisioner) {
    return c.json({ error: '邮件服务未开启' }, 503);
  }
  return { db, uid, email, provisioner };
}
