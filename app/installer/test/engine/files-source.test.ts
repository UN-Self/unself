// SPDX-License-Identifier: AGPL-3.0-only
/**
 * FILES 统一来源解析（#310）行为测试：来源只由实例对象存储 provider 决定（PR #421 后无两值落点）。
 * 只测 resolveFilesSource 的来源口径与显式失败，不碰网络。
 */
import { describe, expect, it } from 'vitest';

import {
  filesSourceVars,
  moduleFilesBucket,
  resolveFilesSource,
  resolveS3Credentials,
  S3_ACCESS_KEY_ENV,
  S3_SECRET_KEY_ENV,
} from '../../src/engine/files-source';
import type { UnselfConfig } from '../../src/engine/config';

function config(storage: UnselfConfig['storage']): UnselfConfig {
  return { domain: '', modules: [], storage };
}

const R2 = { provider: 'r2', bucket: 'unself-storage' } as const;
const S3 = {
  provider: 's3',
  endpoint: 'https://s3.example.com',
  bucket: 'my-bucket',
  region: 'us-east-1',
} as const;

function resolve(storage: UnselfConfig['storage']) {
  return resolveFilesSource({ config: config(storage), moduleId: 'chat' });
}

describe('resolveFilesSource（provider 决定来源；#421 后无落点参数）', () => {
  it('provider=r2 → 模块独立桶（FILES 通道默认形态）', () => {
    expect(resolve(R2)).toEqual({
      kind: 'r2',
      binding: 'FILES',
      origin: 'module',
      bucket: moduleFilesBucket('chat'),
    });
  });

  it('provider=s3 → 自备 S3 参数', () => {
    expect(resolve(S3)).toEqual({
      kind: 's3',
      binding: 'FILES',
      endpoint: 'https://s3.example.com',
      region: 'us-east-1',
      bucket: 'my-bucket',
    });
  });

  it('既有实例（旧 lock 有模块桶）：provider=s3 也保留模块 R2 落点（#310 升级兼容）', () => {
    const preserved = resolveFilesSource({
      config: config(S3),
      moduleId: 'chat',
      existingModuleBucket: true,
    });
    expect(preserved).toEqual({ kind: 'r2', binding: 'FILES', origin: 'module', bucket: moduleFilesBucket('chat') });
  });

  it('无旧模块桶的新装：provider=s3 才走 S3（新选择只对新装/显式切换生效）', () => {
    const fresh = resolveFilesSource({ config: config(S3), moduleId: 'chat' });
    expect(fresh.kind).toBe('s3');
  });

  it('filesSourceVars：仅自备 S3 注入 FILES_S3_* vars', () => {
    expect(filesSourceVars(resolve(R2))).toEqual({});
    expect(filesSourceVars(resolve(S3))).toEqual({
      FILES_S3_ENDPOINT: 'https://s3.example.com',
      FILES_S3_REGION: 'us-east-1',
      FILES_S3_BUCKET: 'my-bucket',
    });
  });
});

describe('resolveS3Credentials（#310 凭据不落 config/lock）', () => {
  it('环境变量齐全 → 返回凭据', () => {
    const env = { [S3_ACCESS_KEY_ENV]: 'AK', [S3_SECRET_KEY_ENV]: 'SK' } as NodeJS.ProcessEnv;
    expect(resolveS3Credentials(env)).toEqual({ accessKeyId: 'AK', secretAccessKey: 'SK' });
  });

  it('缺任一 → 显式失败（不静默渲染空凭据）', () => {
    expect(() => resolveS3Credentials({} as NodeJS.ProcessEnv)).toThrow(new RegExp(S3_ACCESS_KEY_ENV));
    expect(() => resolveS3Credentials({ [S3_ACCESS_KEY_ENV]: 'AK' } as NodeJS.ProcessEnv)).toThrow(
      new RegExp(S3_SECRET_KEY_ENV),
    );
  });
});
