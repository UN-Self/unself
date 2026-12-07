// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import type { ModuleTokenClaims } from '@unself/contracts';
import { verifyModuleToken } from '@unself/sdk';

/** 实例 id 从 env 解析（两种形态同名 MODULE_ID）：缺失 = 部署不完整，fail-closed 503，不回退 manifest.id/默认名（契约 modules.md §8：模块不得硬编码 id）。 */
export function instanceIdFrom(env: Bindings | undefined): string | null {
  const id = env?.MODULE_ID?.trim();
  return id ? id : null;
}

export interface Bindings {
  /** 专属 D1（装配期接线）。 */
  DB: D1Database;
  /** Core 公钥 JWKS（部署期注入，模块本地验签）。 */
  CORE_JWKS_JSON?: string;
  /** Core issuer（可选，非空时校验 iss）。 */
  CORE_ISSUER?: string;
  /** 实例 id 即 aud，装配器部署期注入。 */
  MODULE_ID?: string;
}

export type AppEnv = {
  Bindings: Bindings;
  Variables: { claims: ModuleTokenClaims };
};

/** 全模块唯一认证收口：缺 JWKS 503，缺实例 id 503，token 验不过或 aud/iss 不对 401。 */
export async function requireAuth(c: Context<AppEnv>): Promise<Response | null> {
  const auth = c.req.header('authorization');
  if (!auth?.startsWith('Bearer ')) {
    return c.json({ error: 'missing bearer token' }, 401);
  }
  const moduleId = instanceIdFrom(c.env);
  if (!moduleId) {
    // 部署不完整（未注入 vars/未握手）：不认得这个实例，不验 token、不冒充别的 id——
    // 原回退 manifest.id 会把任意实例当默认实例锁 aud。
    return c.json({ error: 'module id not provisioned' }, 503);
  }
  const coreJwksJson = c.env.CORE_JWKS_JSON;
  if (!coreJwksJson) {
    return c.json({ error: 'jwks not provisioned' }, 503);
  }
  try {
    const claims = await verifyModuleToken(auth.slice(7), {
      coreJwksJson,
      // aud 是实例 id
      audience: moduleId,
    });
    // SDK 只校验 audience，iss 在模块侧补：配了 CORE_ISSUER 就必须对上
    if (c.env.CORE_ISSUER && claims.iss !== c.env.CORE_ISSUER) {
      return c.json({ error: 'token invalid or expired' }, 401);
    }
    c.set('claims', claims);
    return null;
  } catch {
    return c.json({ error: 'token invalid or expired' }, 401);
  }
}
