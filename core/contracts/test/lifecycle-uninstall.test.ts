// SPDX-License-Identifier: AGPL-3.0-only
/**
 * 卸载策略契约（#270 定案；PR #421 改删整库口径）测试：
 * 平台删除该模块的专属资源（CF 专属 D1 库 / 自托管专属 schema），不再按 manifest.tables
 * 逐表删（申报清单字段已删）；模块自带库/桶平台不碰（selfManagedStorage 标记）。
 */
import { describe, expect, it } from 'vitest';

import {
  MODULE_UNINSTALL_STRATEGY,
  platformUninstallPlan,
  type PlatformUninstallPlan,
} from '../src/lifecycle';

describe('卸载策略定案（#270 + PR #421）', () => {
  it('当前策略 = 平台删专属资源（无模块内钩子；不再逐表删）', () => {
    expect(MODULE_UNINSTALL_STRATEGY).toBe('platform-resources-cleanup');
  });

  it('计划只含模块 id + 资源形态：manifest 不再承载落点/表清单', () => {
    // 传多带字段的 manifest 也不影响计划（schema 已删字段，函数只看 id）
    const plan = platformUninstallPlan({ id: 'chat' });
    expect(plan).toEqual({ moduleId: 'chat', resource: 'dedicated-database' });
    expect('tables' in plan).toBe(false);
    expect('level' in plan).toBe(false);
  });

  it('缺省 id 为空串（调用方必须自行定位模块，契约层不猜）', () => {
    expect(platformUninstallPlan({})).toEqual({ moduleId: '', resource: 'dedicated-database' });
  });

  it('计划形状锁定：resource 两值，selfManagedStorage 标记自带库模块', () => {
    const plan: PlatformUninstallPlan = {
      moduleId: 'chat',
      resource: 'dedicated-database',
      selfManagedStorage: true,
    };
    expect(plan.selfManagedStorage).toBe(true);
  });
});
