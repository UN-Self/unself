// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';

/** 创建工作邮箱账户所需的信息。 */
export const CreateMailAccountInputSchema = z.object({
  emailPrefix: z.string(),
  displayName: z.string(),
});

export type CreateMailAccountInput = z.infer<typeof CreateMailAccountInputSchema>;

/** 创建账户后由适配器返回的工作邮箱地址。 */
export const CreateMailAccountOutputSchema = z.object({
  email: z.string().email(),
});

export type CreateMailAccountOutput = z.infer<typeof CreateMailAccountOutputSchema>;

/** 定位已有工作邮箱账户。 */
export const MailAccountEmailInputSchema = z.object({
  email: z.string().email(),
});

export type MailAccountEmailInput = z.infer<typeof MailAccountEmailInputSchema>;

/** 重设工作邮箱账户密码所需的信息。 */
export const ResetMailAccountPasswordInputSchema = MailAccountEmailInputSchema.extend({
  password: z.string(),
});

export type ResetMailAccountPasswordInput = z.infer<typeof ResetMailAccountPasswordInputSchema>;

/** 列出某工作邮箱账户下的应用密码（结果只含元信息，不含 secret）。 */
export const ListAppPasswordsInputSchema = MailAccountEmailInputSchema;

export type ListAppPasswordsInput = z.infer<typeof ListAppPasswordsInputSchema>;

/** 应用密码列表输出：条目不含哈希或明文 secret。 */
export const ListAppPasswordsOutputSchema = z.object({
  appPasswords: z.array(
    z.object({
      id: z.string(),
      description: z.string(),
      createdAt: z.string().nullable(),
      expiresAt: z.string().nullable(),
    }),
  ),
});

export type ListAppPasswordsOutput = z.infer<typeof ListAppPasswordsOutputSchema>;

/** 创建应用密码所需的信息；description 去首尾空白后 1–60 字符。 */
export const CreateAppPasswordInputSchema = MailAccountEmailInputSchema.extend({
  description: z.string().trim().min(1).max(60),
});

export type CreateAppPasswordInput = z.infer<typeof CreateAppPasswordInputSchema>;

/** 创建应用密码的输出；secret 只在这一次响应里返回明文。 */
export const CreateAppPasswordOutputSchema = z.object({
  id: z.string(),
  description: z.string(),
  secret: z.string(),
  createdAt: z.string().nullable(),
});

export type CreateAppPasswordOutput = z.infer<typeof CreateAppPasswordOutputSchema>;

/** 删除应用密码所需的信息。 */
export const DeleteAppPasswordInputSchema = MailAccountEmailInputSchema.extend({
  id: z.string(),
});

export type DeleteAppPasswordInput = z.infer<typeof DeleteAppPasswordInputSchema>;

/**
 * 可选邮件系统的账户开通能力。失败一律由实现抛出；错误面 = 下方的 MailProvisionerError。
 *
 * 应用密码由管理员凭据代用户管理，创建者记为用户本人；secret 只在创建响应返回一次。
 */
export interface MailProvisioner {
  createAccount(input: CreateMailAccountInput): Promise<CreateMailAccountOutput>;
  disableAccount(input: MailAccountEmailInput): Promise<void>;
  enableAccount(input: MailAccountEmailInput): Promise<void>;
  resetPassword(input: ResetMailAccountPasswordInput): Promise<void>;
  listAppPasswords(input: ListAppPasswordsInput): Promise<ListAppPasswordsOutput>;
  createAppPassword(input: CreateAppPasswordInput): Promise<CreateAppPasswordOutput>;
  deleteAppPassword(input: DeleteAppPasswordInput): Promise<void>;
}

/**
 * 邮箱开户/维护的失败归类（#141 自适配器上提；#189 B1 补全）：
 * 调用方按 `code`（必要时叠加 `httpStatus`）判定失败轴，不再嗅探错误文案——
 * 适配器改文案不再让上层分类静默退化。
 * - `ACCOUNT_EXISTS` / `ACCOUNT_NOT_FOUND`：账户级可恢复冲突（沿用 #141）；
 * - `AUTH_FAILED`：Stalwart 拒绝认证（HTTP 401/403，或 API key 未配置）；
 * - `TIMEOUT`：JMAP 在配置时限内未响应（缺省 10s，#189 B5）；
 * - `PASSWORD_REJECTED`：Stalwart 密码策略拒绝（用户输入问题，不是上游故障）；
 * - `UPSTREAM_FAILURE`：其余上游失败（网络、响应形状、写入被拒），原始 HTTP 状态码见 `httpStatus`。
 */
export type MailProvisionerErrorCode =
  | 'ACCOUNT_EXISTS'
  | 'ACCOUNT_NOT_FOUND'
  | 'AUTH_FAILED'
  | 'TIMEOUT'
  | 'PASSWORD_REJECTED'
  | 'UPSTREAM_FAILURE';

/** 结构化失败附带的原始信息；正文人话仍走 message。 */
export interface MailProvisionerErrorOptions {
  /** 上游 HTTP 状态码（失败发生在 JMAP HTTP 边界时才有）——结构化字段，取代上层正则嗅探。 */
  httpStatus?: number;
  /** 原始异常（网络错误等），仅用于排查。 */
  cause?: unknown;
}

/** 携带错误码的开户失败；#18/#17 按需消费 code（#141 契约上提：核心层零适配器依赖）。 */
export class MailProvisionerError extends Error {
  readonly code: MailProvisionerErrorCode;
  readonly httpStatus?: number;

  constructor(
    code: MailProvisionerErrorCode,
    message: string,
    options: MailProvisionerErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'MailProvisionerError';
    this.code = code;
    this.httpStatus = options.httpStatus;
  }
}

/**
 * 内存假实现（#20）：行为语义与 Stalwart 实现一致，给 #18/#22 集成测试用的标准件——
 * 记录调用历史（calls），不发任何网络请求。随错误契约住进 contracts，
 * 核心层测试无需为此依赖具体适配器包（#141）。
 */
export interface FakeMailCall {
  method:
    | 'createAccount'
    | 'disableAccount'
    | 'enableAccount'
    | 'resetPassword'
    | 'listAppPasswords'
    | 'createAppPassword'
    | 'deleteAppPassword';
  input:
    | CreateMailAccountInput
    | MailAccountEmailInput
    | ResetMailAccountPasswordInput
    | ListAppPasswordsInput
    | CreateAppPasswordInput
    | DeleteAppPasswordInput;
}

export interface FakeMailProvisioner extends MailProvisioner {
  /** 按序记录的全部调用。 */
  readonly calls: FakeMailCall[];
  /** 内存中的账户（email → 状态与密码），测试可读。 */
  readonly accounts: Map<
    string,
    {
      displayName: string;
      disabled: boolean;
      password: string;
      appPasswords: Array<{
        id: string;
        description: string;
        secret: string;
        createdAt: string | null;
      }>;
    }
  >;
}

export function createFakeMailProvisioner(): FakeMailProvisioner {
  const calls: FakeMailCall[] = [];
  const accounts = new Map<
    string,
    {
      displayName: string;
      disabled: boolean;
      password: string;
      appPasswords: Array<{
        id: string;
        description: string;
        secret: string;
        createdAt: string | null;
      }>;
    }
  >();
  let appPasswordSeq = 0;

  const requireAccount = (
    email: string,
  ): {
    displayName: string;
    disabled: boolean;
    password: string;
    appPasswords: Array<{
      id: string;
      description: string;
      secret: string;
      createdAt: string | null;
    }>;
  } => {
    const account = accounts.get(email);
    if (!account) {
      throw new MailProvisionerError('ACCOUNT_NOT_FOUND', `邮箱账户 ${email} 不存在`);
    }
    return account;
  };

  return {
    calls,
    accounts,
    async createAccount(input: CreateMailAccountInput): Promise<CreateMailAccountOutput> {
      calls.push({ method: 'createAccount', input });
      const email = `${input.emailPrefix}@example.com`;
      if (accounts.has(email)) {
        throw new MailProvisionerError('ACCOUNT_EXISTS', `邮箱账户 ${email} 已存在`);
      }
      accounts.set(email, {
        displayName: input.displayName,
        disabled: false,
        password: 'fake-initial',
        appPasswords: [],
      });
      return { email };
    },
    async disableAccount(input: MailAccountEmailInput): Promise<void> {
      calls.push({ method: 'disableAccount', input });
      requireAccount(input.email).disabled = true;
    },
    async enableAccount(input: MailAccountEmailInput): Promise<void> {
      calls.push({ method: 'enableAccount', input });
      requireAccount(input.email).disabled = false;
    },
    async resetPassword(input: ResetMailAccountPasswordInput): Promise<void> {
      calls.push({ method: 'resetPassword', input });
      requireAccount(input.email).password = input.password;
    },
    async listAppPasswords(input: ListAppPasswordsInput): Promise<ListAppPasswordsOutput> {
      calls.push({ method: 'listAppPasswords', input });
      const account = requireAccount(input.email);
      return {
        appPasswords: account.appPasswords.map(({ id, description, createdAt }) => ({
          id,
          description,
          createdAt,
          expiresAt: null,
        })),
      };
    },
    async createAppPassword(input: CreateAppPasswordInput): Promise<CreateAppPasswordOutput> {
      calls.push({ method: 'createAppPassword', input });
      const account = requireAccount(input.email);
      const id = `ap_${++appPasswordSeq}`;
      const secret = `app_${(
        crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
      ).slice(0, 40)}`;
      const description = input.description.trim();
      const createdAt = new Date().toISOString();
      account.appPasswords.push({ id, description, secret, createdAt });
      return { id, description, secret, createdAt };
    },
    async deleteAppPassword(input: DeleteAppPasswordInput): Promise<void> {
      calls.push({ method: 'deleteAppPassword', input });
      const account = requireAccount(input.email);
      const index = account.appPasswords.findIndex((item) => item.id === input.id);
      if (index === -1) {
        throw new MailProvisionerError(
          'ACCOUNT_NOT_FOUND',
          `邮箱账户 ${input.email} 不存在应用密码 ${input.id}`,
        );
      }
      account.appPasswords.splice(index, 1);
    },
  };
}
