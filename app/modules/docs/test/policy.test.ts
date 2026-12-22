// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';

import {
  ACCESS_LEVELS,
  ACTIONS,
  ROLES,
  decide,
  may,
  resolveRole,
  type Action,
  type Role,
} from '../src/auth/policy';

/**
 * 权限矩阵是「越权只能靠 API 侧裁决」这条纪律的唯一落点（#358 §10 风险三条）。
 * 逐格断言，不留「反正 owner 能过」的推断空隙。
 */
describe('角色 × 动作矩阵', () => {
  const matrix: Record<Role, Record<Action, boolean>> = {
    owner: { read: true, write: true, delete: true },
    editor: { read: true, write: true, delete: false },
    viewer: { read: true, write: false, delete: false },
  };

  for (const role of ROLES) {
    for (const action of ACTIONS) {
      it(`${role} × ${action} → ${matrix[role][action] ? '放行' : '拒绝'}`, () => {
        expect(may(role, action)).toBe(matrix[role][action]);
      });
    }
  }

  it('非成员（null）任何动作都不放行', () => {
    for (const action of ACTIONS) expect(may(null, action)).toBe(false);
  });
});

describe('裁决顺序：404 先于 403', () => {
  it('非成员 → 404（不是 403，存在性不外泄）', () => {
    expect(decide(null, 'read')).toEqual({ allow: false, status: 404 });
    expect(decide(null, 'write')).toEqual({ allow: false, status: 404 });
    expect(decide(null, 'delete')).toEqual({ allow: false, status: 404 });
  });

  it('是成员但角色不够 → 403', () => {
    expect(decide('viewer', 'write')).toEqual({ allow: false, status: 403 });
    expect(decide('viewer', 'delete')).toEqual({ allow: false, status: 403 });
    expect(decide('editor', 'delete')).toEqual({ allow: false, status: 403 });
  });

  it('够格 → 放行', () => {
    expect(decide('owner', 'delete')).toEqual({ allow: true });
    expect(decide('editor', 'write')).toEqual({ allow: true });
    expect(decide('viewer', 'read')).toEqual({ allow: true });
  });
});

describe('resolveRole：owner > 成员行 > access > null', () => {
  it('owner_id 命中即 owner，哪怕成员表残留 viewer 或 access 打开', () => {
    expect(resolveRole({ ownerId: 'u1', userId: 'u1', memberRole: 'viewer' })).toBe('owner');
    expect(resolveRole({ ownerId: 'u1', userId: 'u1', access: 'read_all' })).toBe('owner');
  });

  it('非 owner 有成员行时按成员表取值，优先于 access', () => {
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', memberRole: 'editor', access: 'private' })).toBe('editor');
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', memberRole: 'viewer', access: 'edit_all' })).toBe('viewer');
  });

  it('无成员行时按 access：edit_all → editor，read_all → viewer，private / 缺省 → null', () => {
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', access: 'edit_all' })).toBe('editor');
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', access: 'read_all' })).toBe('viewer');
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', access: 'private' })).toBeNull();
    expect(resolveRole({ ownerId: 'u1', userId: 'u2' })).toBeNull();
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', access: 'unknown' })).toBeNull();
  });

  it('成员表脏值 fail-closed → null，不回落到 access', () => {
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', memberRole: 'admin', access: 'read_all' })).toBeNull();
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', memberRole: '', access: 'edit_all' })).toBeNull();
    expect(resolveRole({ ownerId: 'u1', userId: 'u2', memberRole: null, access: 'read_all' })).toBe('viewer');
  });

  it('三种 access 都能裁决出正确的动作边界', () => {
    expect(ACCESS_LEVELS).toEqual(['private', 'read_all', 'edit_all']);
    const readAll = resolveRole({ ownerId: 'u1', userId: 'u2', access: 'read_all' });
    expect(decide(readAll, 'read')).toEqual({ allow: true });
    expect(decide(readAll, 'write')).toEqual({ allow: false, status: 403 });
    const editAll = resolveRole({ ownerId: 'u1', userId: 'u2', access: 'edit_all' });
    expect(decide(editAll, 'write')).toEqual({ allow: true });
    expect(decide(editAll, 'delete')).toEqual({ allow: false, status: 403 });
    const privateDoc = resolveRole({ ownerId: 'u1', userId: 'u2', access: 'private' });
    expect(decide(privateDoc, 'read')).toEqual({ allow: false, status: 404 });
  });

  it('owner 判定用 id 相等，不做字符串归一（id 由 core 签发，不做业务加工）', () => {
    expect(resolveRole({ ownerId: 'user-1', userId: 'USER-1', memberRole: 'editor' })).toBe('editor');
  });
});
