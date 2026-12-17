// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';

import {
  createFakeMailProvisioner,
  MailProvisionerError,
  type MailProvisioner,
} from '../src/index';
import {
  createFakeMailProvisioner as createFakeDirect,
  MailProvisionerError as MailProvisionerErrorDirect,
} from '../src/mail-provisioner';

/** #141 防回退守卫：错误契约必须从 contracts 公开出面，core-api 只认这个口。 */
describe('mail-provisioner 错误契约（#141）', () => {
  it('从包入口与模块文件导出同一构造器：code 挂类实例、name 固定、是 Error 子类', () => {
    expect(MailProvisionerErrorDirect).toBe(MailProvisionerError);
    const error = new MailProvisionerError('ACCOUNT_EXISTS', '邮箱账户 u1@example.com 已存在');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('MailProvisionerError');
    expect(error.code).toBe('ACCOUNT_EXISTS');
    expect(error.message).toBe('邮箱账户 u1@example.com 已存在');
    expect(error.httpStatus).toBeUndefined();
  });

  it('#189 B1：失败轴以结构化字段携带（code 归类 + httpStatus 原始状态码 + cause），上层不匹配文案', () => {
    const cause = new TypeError('fetch failed');
    const error = new MailProvisionerError('AUTH_FAILED', '上游拒绝（文案可随时改）', {
      httpStatus: 403,
      cause,
    });
    expect(error.code).toBe('AUTH_FAILED');
    expect(error.httpStatus).toBe(403);
    expect(error.cause).toBe(cause);

    // 五个错误码都在契约里（调用方按 code 分类，不靠 grep message）
    const codes = [
      'ACCOUNT_EXISTS',
      'ACCOUNT_NOT_FOUND',
      'AUTH_FAILED',
      'TIMEOUT',
      'PASSWORD_REJECTED',
      'UPSTREAM_FAILURE',
    ] as const;
    for (const code of codes) {
      expect(new MailProvisionerError(code, 'x').code).toBe(code);
    }
  });

  it('fake 抛出的错误可用 contracts 的 MailProvisionerError 捕获并读 code', async () => {
    const provisioner: MailProvisioner = createFakeDirect();
    const error = await provisioner
      .resetPassword({ email: 'no@example.com', password: 'x' })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(MailProvisionerError);
    expect((error as MailProvisionerError).code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('假实现行为基准：记录调用、开重复号抛 ACCOUNT_EXISTS', async () => {
    const provisioner: MailProvisioner = createFakeMailProvisioner();
    await provisioner.createAccount({ emailPrefix: 'u1', displayName: '一' });
    await expect(
      provisioner.createAccount({ emailPrefix: 'u1', displayName: '一' }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_EXISTS' });
    expect(createFakeMailProvisioner().calls).toEqual([]);
  });

  it('假实现应用密码：create 返回一次性 secret，list 只回元信息并记录调用', async () => {
    const provisioner: MailProvisioner = createFakeMailProvisioner();
    const { email } = await provisioner.createAccount({ emailPrefix: 'u1', displayName: '一' });
    const created = await provisioner.createAppPassword({ email, description: '手机邮件' });
    expect(created.secret).toMatch(/^app_[0-9a-f]{40}$/);
    expect(created).toMatchObject({ description: '手机邮件', createdAt: expect.any(String) });

    const listed = await provisioner.listAppPasswords({ email });
    expect(listed).toEqual({
      appPasswords: [
        {
          id: created.id,
          description: '手机邮件',
          createdAt: created.createdAt,
          expiresAt: null,
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(created.secret);
    expect((provisioner as ReturnType<typeof createFakeMailProvisioner>).calls.map((call) => call.method)).toEqual([
      'createAccount',
      'createAppPassword',
      'listAppPasswords',
    ]);
  });

  it('假实现删除应用密码：不存在的 id 抛 ACCOUNT_NOT_FOUND，存在则从列表移除', async () => {
    const provisioner: MailProvisioner = createFakeMailProvisioner();
    const { email } = await provisioner.createAccount({ emailPrefix: 'u2', displayName: '二' });
    const created = await provisioner.createAppPassword({ email, description: '脚本' });
    await expect(
      provisioner.deleteAppPassword({ email, id: 'ap_missing' }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });

    await expect(
      provisioner.deleteAppPassword({ email, id: created.id }),
    ).resolves.toBeUndefined();
    await expect(provisioner.listAppPasswords({ email })).resolves.toEqual({ appPasswords: [] });
  });
});
