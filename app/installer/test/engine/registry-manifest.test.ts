// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { buildManifestSnapshot } from '../../src/engine/registry';

/** 非默认值清单（包根 JSON）：契约 v1 字段（#243）；未知权限词在 schema 层直接抛错。 */
const DEMO_MANIFEST = `${JSON.stringify(
  {
    id: 'demo-mod',
    route: '/m/demo-mod',
    version: '1.2.3',
    icon: 'chart-bar',
    description: '计数器演示',
    runtimes: ['worker'],
    permissions: ['storage', 'notify'],
  },
  null,
  2,
)}\n`;

describe('buildManifestSnapshot（§5.5 快照 · 包根 manifest.json · 契约 v1）', () => {
  it('permissions/runtimes 来自清单，全字段（含 description/icon/version）与清单一致', () => {
    const manifest = buildManifestSnapshot({
      manifestText: DEMO_MANIFEST,
      moduleId: 'demo-mod',
    });
    expect(manifest.permissions).toEqual(['storage', 'notify']);
    expect(manifest.runtimes).toEqual(['worker']);
    expect(manifest.id).toBe('demo-mod');
    expect(manifest.route).toBe('/m/demo-mod');
    expect(manifest.version).toBe('1.2.3');
    expect(manifest.icon).toBe('chart-bar');
    expect(manifest.description).toBe('计数器演示');
    // #349 U9：快照不承载地址（真值面 = 注册表 entry 列）
    expect((manifest as unknown as Record<string, unknown>).entry).toBeUndefined();
  });

  it('最小清单回退：id/route/moduleId 兜底、runtimes 缺失即拒（#243 必填）', () => {
    expect(() =>
      buildManifestSnapshot({
        manifestText: '{"id":"bare","route":"/m/bare","version":"0.1.0"}',
        moduleId: 'bare',
      }),
    ).toThrow(/runtimes/);
  });

  it('storage/tables 旧键（PR #421 已删字段）不再进快照', () => {
    const manifest = buildManifestSnapshot({
      manifestText: JSON.stringify({
        id: 'demo-mod',
        runtimes: ['worker'],
        storage: { accepts: ['core'], preferred: 'core' },
        tables: ['demo_items'],
      }),
      moduleId: 'demo-mod',
    });
    expect((manifest as unknown as Record<string, unknown>).storage).toBeUndefined();
    expect((manifest as unknown as Record<string, unknown>).tables).toBeUndefined();
  });
});

describe('未知权限词（#243：安装时直接拒绝）', () => {
  it('词表外能力词 → schema 层抛错，不静默忽略（错误面含词表提示）', () => {
    expect(() =>
      buildManifestSnapshot({
        manifestText: JSON.stringify({ id: 'demo-mod', runtimes: ['worker'], permissions: ['chat'] }),
        moduleId: 'demo-mod',
      }),
    ).toThrow(/permissions/);
  });
});
