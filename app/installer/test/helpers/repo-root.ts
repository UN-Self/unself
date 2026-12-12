// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 测试用仓库根定位（#303 纪律：**测试不得按目录深度硬算仓库根**）。
 *
 * 为什么：`new URL('../../../..', import.meta.url)` 这类写法在搬目录时**不会报错**，
 * 只会静默算到别的目录（#303 当天一次踩出 14 处，报出「模块目录不存在」这种由路径算歪引起的错）。
 * 行为测试不该输在目录位置上——所以向上找 `pnpm-workspace.yaml`（仓库的稳定标记），
 * 目录怎么搬、包怎么改名都不影响。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 从 fromDir 逐级向上找 `pnpm-workspace.yaml`，返回仓库根绝对路径。 */
export function findRepoRoot(fromDir: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = fromDir;
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`找不到仓库根：从 ${fromDir} 向上没有 pnpm-workspace.yaml`);
    }
    dir = parent;
  }
}

/** 本测试进程所在的仓库根（探针一次，后续复用）。 */
export const REPO_ROOT = findRepoRoot();

/**
 * 仓库内官方模块的当前版本号（读 `app/modules/<id>/package.json`，与 manifest.yaml 同步）。
 *
 * 为什么不用字面量：模块版本按 SemVer 随发版推进，测试里写死 `0.2.0` 会让每一次补位
 * bump 都把十几处断言染红——版本是模块自己的数据，测试该读它，不该抄它。
 */
export function repoModuleVersion(id: string): string {
  const pkgPath = join(REPO_ROOT, 'app', 'modules', id, 'package.json');
  const version = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }).version;
  if (!version) throw new Error(`模块 ${id} 的 package.json 缺 version：${pkgPath}`);
  return version;
}
