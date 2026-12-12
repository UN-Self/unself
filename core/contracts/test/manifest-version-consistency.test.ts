// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 官方模块版本一致性守卫（PR C；#426 改读包根 JSON 清单）。
 *
 * 模块包根 `manifest.json` 的 `version` 是安装侧认的真相（契约 v1 必填字段，docs/modules.md §2/§3）；
 * `package.json` 的 `version` 只用于发 npm。两边版本号必须一致（docs/modules.md §2），
 * 但仓库里没有机制强制它——chat 就曾只改 package.json，清单停在 0.1.0，
 * 装出来的实例版本和包本身对不上。
 *
 * 这里遍历 app/modules/* 下所有带包根 manifest.json 的模块，任一处漂移即红；CI 门禁
 * （build / typecheck / test）里的 test 会把只改一边的改动当场拦住。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ModuleManifestSchema } from '../src/manifest';
import { findRepoRoot } from './helpers/repo-root';

const REPO_ROOT = findRepoRoot();
const MODULES_DIR = join(REPO_ROOT, 'app', 'modules');

/** 仓库里带包根 manifest.json 的模块目录名（排序固定，失败信息可复现）。 */
const MODULE_IDS = readdirSync(MODULES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(MODULES_DIR, entry.name, 'manifest.json')))
  .map((entry) => entry.name)
  .sort();

describe('官方模块包根 manifest.json 与 package.json 版本一致（docs/modules.md §2）', () => {
  it('扫描到模块目录（目录布局变化时守卫不得静默空转）', () => {
    expect(MODULE_IDS.length).toBeGreaterThan(0);
  });

  it.each(MODULE_IDS)('%s：两份版本号一致', (moduleId) => {
    const moduleDir = join(MODULES_DIR, moduleId);
    const manifestPath = join(moduleDir, 'manifest.json');
    const packagePath = join(moduleDir, 'package.json');

    const manifest = ModuleManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: string };

    expect(
      pkg.version,
      `${moduleId}：manifest.json 的 version=${manifest.version}，package.json 的 version=${pkg.version ?? '(缺失)'}——两边必须一致（docs/modules.md §2），只改一边会让安装器记下与包不同的版本`,
    ).toBe(manifest.version);
  });
});
