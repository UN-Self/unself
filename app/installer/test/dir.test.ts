// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createInstanceDir, deriveNamespace, instanceLayout, INSTANCE_DIR_NAME, loadInstance } from '../src/lib/dir';
import { repoModuleVersion } from './helpers/repo-root';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'unself-dir-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('instanceLayout', () => {
  it('按决策 #53 布局拼路径', () => {
    const layout = instanceLayout('/srv/demo');
    expect(layout.instanceDir).toBe(join('/srv/demo', INSTANCE_DIR_NAME));
    expect(layout.configPath).toBe(join(layout.instanceDir, 'unself.config.jsonc'));
    expect(layout.lockPath).toBe(join(layout.instanceDir, 'unself.lock'));
    expect(layout.generatedDir).toBe(join(layout.instanceDir, 'generated'));
  });
});

describe('createInstanceDir', () => {
  it('首跑生成 config（默认 modules = 官方模块的 npm 串）、lock 骨架与 generated 目录', () => {
    const res = createInstanceDir(root);
    expect(res.configCreated).toBe(true);
    expect(res.lockCreated).toBe(true);

    const config = readFileSync(res.layout.configPath, 'utf8');
    expect(config).toContain('SPDX-License-Identifier: AGPL-3.0-only');
    expect(config).toContain('"domain": ""');
    // #77：官方模块也写 npm 串（没有 official/builtin 特权来源）
    expect(config).toContain(
      `"modules": [{ "id": "hello", "source": "npm:@unself/hello@${repoModuleVersion('hello')}" }]`,
    );
    expect(config).toContain('"provider": "r2"');
    // #272：命名空间落成显式字段（从实例目录名派生）
    expect(config).toContain(`"namespace": "${deriveNamespace(root.split('/').pop() as string)}"`);
    expect(res.namespace).toBe(deriveNamespace(root.split('/').pop() as string));

    const lock = JSON.parse(readFileSync(res.layout.lockPath, 'utf8')) as Record<string, unknown>;
    // #269：骨架必须过引擎 LockFileSchema（旧 {instance:{},modules:[]} 会被引擎判非法）
    expect(lock).toEqual({ lockVersion: 1, generatedAt: expect.any(String), modules: {} });
  });

  it('opts.modules 覆盖默认模块列表（对象条目）', () => {
    const res = createInstanceDir(root, { modules: [{ id: 'notes', source: 'npm:@acme/notes@0.1.0' }] });
    expect(readFileSync(res.layout.configPath, 'utf8')).toContain('"modules": [{ "id": "notes", "source": "npm:@acme/notes@0.1.0" }]');
  });

  it('#272 deriveNamespace：非法字符转 -、去首尾/重复、空回退 unself、限长', () => {
    expect(deriveNamespace('mysite')).toBe('mysite');
    expect(deriveNamespace('My Site')).toBe('my-site');
    expect(deriveNamespace('--a--b--')).toBe('a-b');
    expect(deriveNamespace('   ')).toBe('unself');
    expect(deriveNamespace('x'.repeat(60)).length).toBeLessThanOrEqual(40);
  });

  it('#272 显式 opts.namespace 写进配置', () => {
    const res = createInstanceDir(root, { namespace: 'custom-ns' });
    expect(res.namespace).toBe('custom-ns');
    expect(readFileSync(res.layout.configPath, 'utf8')).toContain('"namespace": "custom-ns"');
  });

  it('幂等：二跑不覆盖用户手改的 config 与已有 lock', () => {
    createInstanceDir(root);
    const layout = instanceLayout(root);
    const handEdited = readFileSync(layout.configPath, 'utf8').replace(
      '"domain": ""',
      '"domain": "demo.example.com"',
    );
    // 模拟用户手改
    writeFileSync(layout.configPath, handEdited);

    const second = createInstanceDir(root, { modules: [{ id: 'other', source: 'npm:@acme/other@0.1.0' }] });
    expect(second.configCreated).toBe(false);
    expect(second.lockCreated).toBe(false);
    expect(readFileSync(layout.configPath, 'utf8')).toBe(handEdited);
    expect(readFileSync(layout.configPath, 'utf8')).toContain('"domain": "demo.example.com"');
  });

  it('lock 骨架无秘密字段（形状秘密断言）', () => {
    const res = createInstanceDir(root);
    const raw = readFileSync(res.layout.lockPath, 'utf8');
    expect(raw).toMatch(/"lockVersion"/);
    expect(raw.toLowerCase()).not.toMatch(/secret|token|password|key/);
  });
});

describe('loadInstance', () => {
  it('目录与 config 都在 → 返回父目录名与 resolve 后路径', () => {
    createInstanceDir(root);
    const inst = loadInstance(root);
    expect(inst.name).toBe(root.split('/').pop());
    expect(inst.path.endsWith(join(INSTANCE_DIR_NAME))).toBe(true);
  });

  it('实例目录缺失 → 人话 Error 含路径', () => {
    expect(() => loadInstance(root)).toThrowError(/实例目录不存在/);
    try {
      loadInstance(root);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as Error).message).toContain(root);
    }
  });

  it('config 缺失 → 人话 Error 含配置路径', () => {
    const layout = instanceLayout(root);
    mkdirSync(layout.instanceDir, { recursive: true });
    try {
      loadInstance(root);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as Error).message).toContain(layout.configPath);
    }
  });
});
