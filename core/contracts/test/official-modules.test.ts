// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ModuleManifestSchema } from '../src/manifest';
import { tableNamesFromSql, validateModulePackage } from '../src/validate';
import { findRepoRoot } from './helpers/repo-root';

/** 仓库根（core/contracts → 上两级）。 */
const REPO_ROOT = findRepoRoot();

/** 模块包根 manifest.json 的原文（唯一真相位置，#426）。 */
function readManifestJson(moduleId: string): string {
  return readFileSync(join(REPO_ROOT, 'app', 'modules', moduleId, 'manifest.json'), 'utf8');
}

/** 官方模块包输入（worker 入口 = 模块源入口；LICENSE 取仓库根，官方同源分发）。 */
function officialInput(moduleId: 'hello' | 'chat'): Parameters<typeof validateModulePackage>[0] {
  const manifestText = readManifestJson(moduleId);
  const input: Parameters<typeof validateModulePackage>[0] = {
    manifestText, // 包根 JSON 原文直接入
    packageName: moduleId,
    workerText: readFileSync(
      join(
        REPO_ROOT,
        'app',
        'modules',
        moduleId,
        moduleId === 'hello' ? 'src/index.ts' : 'worker/src/index.js',
      ),
      'utf8',
    ),
    licenseText: readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8'),
  };
  if (moduleId === 'chat') {
    input.migrations = {};
    const directory = join(REPO_ROOT, 'app', 'modules', 'chat', 'migrations', 'chat');
    for (const file of readdirSync(directory).filter((name) => name === '0001_baseline.sql' || name === '0004_message_deletion_audit.sql' || name === '0005_message_blocks.sql').sort()) {
      input.migrations[`chat/${file}`] = readFileSync(join(directory, file), 'utf8');
    }
  }
  return input;
}

describe('官方模块迁移到契约 v1 并通过 validate（验收①）', () => {
  it('hello manifest.json 过 ModuleManifestSchema（新字段：runtimes/permissions，无 requires/capabilities）', () => {
    const text = readManifestJson('hello');
    const manifest = ModuleManifestSchema.parse(JSON.parse(text));
    expect(manifest.id).toBe('hello');
    expect(manifest.runtimes).toEqual(['worker']);
    expect(manifest.permissions).toEqual(['storage']);
    // PR #421：落点由 core 按部署环境提供，manifest 不再声明 storage
    expect(manifest).not.toHaveProperty('storage');
    // U8（#349）：config 块进契约对象（真实文件锁定形状：list-of-maps 声明序）
    expect(manifest.config).toEqual([{ key: 'greeting', label: '问候语', type: 'string', required: true }]);
  });

  it('hello 通过 validate（真实文件：manifest.json + LICENSE + worker 入口）', () => {
    const result = validateModulePackage(officialInput('hello'));
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('chat manifest.json 过 ModuleManifestSchema（PR #421：storage/tables 已从清单删除）', () => {
    const text = readManifestJson('chat');
    const manifest = ModuleManifestSchema.parse(JSON.parse(text));
    // 官方模块清单还没清 storage/tables 块（归 W4）；PR #421 下它们不再被解析、也不再拦安装
    expect(manifest).not.toHaveProperty('storage');
    expect(manifest).not.toHaveProperty('tables');
    expect(manifest.permissions).toEqual(['storage', 'notify']);
  });

  it('chat 通过 validate：迁移护栏照旧（前缀/外键/命名/幂等），申报清单已不存在', () => {
    const input = officialInput('chat');
    const result = validateModulePackage(input);
    // 迁移链全部纳入校验：新表通过独立迁移加入，不能只看 0001 基线。
    const chatSql = Object.entries(input.migrations ?? {})
      .filter(([name]) => name.startsWith('chat/'))
      .map(([, sql]) => sql).join('\n');
    expect(tableNamesFromSql(chatSql)).toHaveLength(21);
    expect(tableNamesFromSql(chatSql).every((t) => !t.startsWith('chat_'))).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
