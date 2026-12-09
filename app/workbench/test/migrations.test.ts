// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { createCoreDb } from './test-factory';

describe('core D1 migration', () => {
  it('baseline seed can be reapplied while preserving notification types', () => {
    const db = createCoreDb();
    try {
      const baseline = fileURLToPath(new URL('../migrations/core/0001_init.sql', import.meta.url));
      expect(() => db.sqlite.exec(readFileSync(baseline, 'utf8'))).not.toThrow();
      expect(db.query<{ type: string }>('SELECT type FROM notification_types ORDER BY type')).toEqual([
        { type: 'account_ready' },
        { type: 'invite_pending' },
        { type: 'invite_result' },
        { type: 'module_notify' }, // #243：模块通知（站内渠道）
        { type: 'module_toggled' },
      ]);
    } finally {
      db.close();
    }
  });

  it('stores notifications for an invited email before a recipient user exists', () => {
    const db = createCoreDb();
    try {
      db.run(
        'INSERT INTO notifications (id, invited_email, type, payload) VALUES (?, ?, ?, ?)',
        'n_1',
        'alice@personal.example',
        'account_ready',
        '{}',
      );
      expect(
        db.first<{ user_id: string | null; invited_email: string; is_read: number }>(
          'SELECT user_id, invited_email, is_read FROM notifications WHERE id = ?',
          'n_1',
        ),
      ).toEqual({ user_id: null, invited_email: 'alice@personal.example', is_read: 0 });
    } finally {
      db.close();
    }
  });
});

/**
 * #340 0011 拆键：硬性走「存量老库升级」路径——只应用 0001-0010、种旧 `mail` 行后再跑 0011。
 * createCoreDb 是全量重放（全新库），测不到「旧数据在场时拆键」这一升级语义，不能只测它。
 */
function legacyCoreDb(): { sqlite: DatabaseSync; apply0011: () => void } {
  const dir = fileURLToPath(new URL('../migrations/core/', import.meta.url));
  const sqlite = new DatabaseSync(':memory:');
  const applied = readdirSync(dir)
    .map((file) => ({ file, prefix: /^(\d{4})_/.exec(file)?.[1] }))
    .filter(({ file, prefix }) => prefix !== undefined && Number(prefix) <= 10 && file.endsWith('.sql'))
    .sort((a, b) => a.file.localeCompare(b.file));
  for (const { file } of applied) {
    sqlite.exec(readFileSync(`${dir}/${file}`, 'utf8'));
  }
  const sql0011 = readFileSync(`${dir}/0011_split_mail_config.sql`, 'utf8');
  return {
    sqlite,
    apply0011: () => sqlite.exec(sql0011),
  };
}

/** 直读两行的落库原文（JSON 字符串原样，断言键值与布尔字面量）。 */
function splitRows(sqlite: DatabaseSync): { stalwart: string | null; smtp: string | null } {
  const stalwart = sqlite.prepare("SELECT value FROM instance_config WHERE key = 'mail_stalwart'").get() as
    | { value: string }
    | undefined;
  const smtp = sqlite.prepare("SELECT value FROM instance_config WHERE key = 'mail_smtp'").get() as
    | { value: string }
    | undefined;
  return { stalwart: stalwart?.value ?? null, smtp: smtp?.value ?? null };
}

describe('0011 拆键（老库 0001-0010 已应用 + 0011，#340）', () => {
  it('两侧字段齐（无 enabled 字段的老数据）→ 两行 enabled:true 缺省开，portalUrl 保留，只挑各自字段', () => {
    const { sqlite, apply0011 } = legacyCoreDb();
    try {
      sqlite
        .prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)')
        .run(
          'mail',
          JSON.stringify({
            baseUrl: 'https://mail.example.com',
            apiKey: 'k',
            domain: 'example.com',
            portalUrl: 'https://portal.example.com',
            host: 'smtp.example.com',
            port: 465,
            username: 'bot',
            password: 'secret',
            from: 'noreply@example.com',
          }),
        );

      apply0011();

      const { stalwart, smtp } = splitRows(sqlite);
      expect(JSON.parse(stalwart!)).toEqual({
        enabled: true,
        baseUrl: 'https://mail.example.com',
        apiKey: 'k',
        domain: 'example.com',
        portalUrl: 'https://portal.example.com',
      });
      expect(JSON.parse(smtp!)).toEqual({
        enabled: true,
        host: 'smtp.example.com',
        port: 465,
        username: 'bot',
        password: 'secret',
        from: 'noreply@example.com',
      });
      // JSON 布尔字面量（D5 硬要求）：数字 1/0 在 JS 里 !== true/false，读侧 enabled === true 会翻车。
      expect(stalwart).toContain('"enabled":true');
      expect(smtp).toContain('"enabled":true');
    } finally {
      sqlite.close();
    }
  });

  it('仅 stalwart 侧字段（无任何 smtp 字段）→ 只落 mail_stalwart 行，mail_smtp 不写行', () => {
    const { sqlite, apply0011 } = legacyCoreDb();
    try {
      sqlite
        .prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)')
        .run('mail', JSON.stringify({ baseUrl: 'https://mail.example.com', apiKey: 'k', domain: 'example.com' }));

      apply0011();

      const { stalwart, smtp } = splitRows(sqlite);
      expect(JSON.parse(stalwart!)).toEqual({ enabled: true, baseUrl: 'https://mail.example.com', apiKey: 'k', domain: 'example.com' });
      expect(smtp).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('仅 smtp 侧字段（无任何 stalwart 字段）→ 只落 mail_smtp 行，mail_stalwart 不写行', () => {
    const { sqlite, apply0011 } = legacyCoreDb();
    try {
      sqlite
        .prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)')
        .run('mail', JSON.stringify({ host: 'smtp.example.com', port: 465, username: 'bot', password: 'secret', from: 'noreply@example.com' }));

      apply0011();

      const { stalwart, smtp } = splitRows(sqlite);
      expect(stalwart).toBeNull();
      expect(JSON.parse(smtp!)).toEqual({ enabled: true, host: 'smtp.example.com', port: 465, username: 'bot', password: 'secret', from: 'noreply@example.com' });
    } finally {
      sqlite.close();
    }
  });

  it('旧 enabled:false + 两侧字段齐 → 两行 enabled:false 字段照抄；旧 mail 行保留不删（D2 回滚兼容）', () => {
    const { sqlite, apply0011 } = legacyCoreDb();
    try {
      const old = JSON.stringify({
        enabled: false,
        baseUrl: 'https://mail.example.com',
        apiKey: 'k',
        domain: 'example.com',
        host: 'smtp.example.com',
        port: 465,
        username: 'bot',
        password: 'secret',
        from: 'noreply@example.com',
      });
      sqlite.prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)').run('mail', old);

      apply0011();

      const { stalwart, smtp } = splitRows(sqlite);
      expect(stalwart).toContain('"enabled":false');
      expect(smtp).toContain('"enabled":false');
      expect(JSON.parse(stalwart!)).toMatchObject({ baseUrl: 'https://mail.example.com', apiKey: 'k', domain: 'example.com' });
      expect(JSON.parse(smtp!)).toMatchObject({ host: 'smtp.example.com', port: 465, from: 'noreply@example.com' });
      // 旧行原样保留：回滚到旧版本代码仍读得到完整配置。
      expect(sqlite.prepare("SELECT value FROM instance_config WHERE key = 'mail'").get()).toEqual({ value: old });
    } finally {
      sqlite.close();
    }
  });

  it('半配置（旧值开但侧字段不全）→ 落行但 enabled=false，只抄在场字段；空对象 / 损坏 JSON → 零行', () => {
    const { sqlite, apply0011 } = legacyCoreDb();
    try {
      // 半配置：stalwart 只有 domain（缺 baseUrl/apiKey）；smtp 只有 host+username。
      sqlite
        .prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)')
        .run('mail', JSON.stringify({ domain: 'example.com', host: 'smtp.example.com', username: 'bot' }));

      apply0011();

      const { stalwart, smtp } = splitRows(sqlite);
      expect(JSON.parse(stalwart!)).toEqual({ enabled: false, domain: 'example.com' });
      expect(stalwart).toContain('"enabled":false');
      expect(JSON.parse(smtp!)).toEqual({ enabled: false, host: 'smtp.example.com', username: 'bot' });

      // 空对象：两侧全空 → 零行。
      sqlite.prepare('DELETE FROM instance_config').run();
      sqlite.prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)').run('mail', '{}');
      apply0011();
      expect(splitRows(sqlite)).toEqual({ stalwart: null, smtp: null });

      // 损坏 JSON：不抛错、零行（升级不因脏数据中断）。
      sqlite.prepare('DELETE FROM instance_config').run();
      sqlite.prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)').run('mail', '{broken');
      expect(() => apply0011()).not.toThrow();
      expect(splitRows(sqlite)).toEqual({ stalwart: null, smtp: null });
    } finally {
      sqlite.close();
    }
  });

  it('脏数据边界：JSON null 的 portalUrl 不算字段（不凭空建段）；字符串端口按数字收下', () => {
    const { sqlite, apply0011 } = legacyCoreDb();
    try {
      // portalUrl 为 JSON null：既不是「在场字段」，也不该被抄成 "portalUrl":null。
      sqlite
        .prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)')
        .run('mail', JSON.stringify({ portalUrl: null, enabled: false }));
      apply0011();
      expect(splitRows(sqlite)).toEqual({ stalwart: null, smtp: null });

      // 历史/手工数据的字符串端口：不该丢 port、更不该因类型不符把发信轴静默关掉。
      sqlite.prepare('DELETE FROM instance_config').run();
      sqlite
        .prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)')
        .run(
          'mail',
          JSON.stringify({
            host: 'smtp.example.com',
            port: '465',
            username: 'bot',
            password: 'secret',
            from: 'noreply@example.com',
          }),
        );
      apply0011();
      const { smtp } = splitRows(sqlite);
      expect(JSON.parse(smtp!)).toEqual({
        enabled: true,
        host: 'smtp.example.com',
        port: 465,
        username: 'bot',
        password: 'secret',
        from: 'noreply@example.com',
      });
      expect(smtp).toContain('"port":465');
    } finally {
      sqlite.close();
    }
  });

  it('幂等：完整场景重复应用 0011 → 行不重复、值不变', () => {
    const { sqlite, apply0011 } = legacyCoreDb();
    try {
      sqlite
        .prepare('INSERT INTO instance_config (key, value) VALUES (?, ?)')
        .run(
          'mail',
          JSON.stringify({
            baseUrl: 'https://mail.example.com',
            apiKey: 'k',
            domain: 'example.com',
            host: 'smtp.example.com',
            port: 465,
            username: 'bot',
            password: 'secret',
            from: 'noreply@example.com',
          }),
        );

      apply0011();
      const first = splitRows(sqlite);
      apply0011();
      const second = splitRows(sqlite);

      expect(second).toEqual(first);
      expect(JSON.parse(second.stalwart!)).toEqual({
        enabled: true,
        baseUrl: 'https://mail.example.com',
        apiKey: 'k',
        domain: 'example.com',
      });
    } finally {
      sqlite.close();
    }
  });
});

/**
 * #348 0012 落点列：硬性走「存量老库升级」路径——只应用 0001-0011、种旧 registry 行
 * 后再跑 0012（createCoreDb 是全新库，测不到「存量行补默认值」这一升级语义）。
 */
function legacyCoreDb0011(): DatabaseSync {
  const dir = fileURLToPath(new URL('../migrations/core/', import.meta.url));
  const sqlite = new DatabaseSync(':memory:');
  const applied = readdirSync(dir)
    .map((file) => ({ file, prefix: /^(\d{4})_/.exec(file)?.[1] }))
    .filter(({ file, prefix }) => prefix !== undefined && Number(prefix) <= 11 && file.endsWith('.sql'))
    .sort((a, b) => a.file.localeCompare(b.file));
  for (const { file } of applied) {
    sqlite.exec(readFileSync(`${dir}/${file}`, 'utf8'));
  }
  return sqlite;
}

function apply0012(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(fileURLToPath(new URL('../migrations/core/0012_registry_provisioning.sql', import.meta.url)), 'utf8'));
}

describe('0012 落点列（老库 0001-0011 已应用 + 0012，#348）', () => {
  it('存量行升级：mode 补默认 cloudflare，entry 为 NULL（storage_level 同批建列，后由 0018 删）', () => {
    const sqlite = legacyCoreDb0011();
    try {
      sqlite
        .prepare("INSERT INTO module_registry (id, enabled, version, manifest_json) VALUES ('hello', 1, '0.1.0', '{}')")
        .run();

      apply0012(sqlite);

      const row = sqlite.prepare("SELECT entry, storage_level, mode FROM module_registry WHERE id = 'hello'").get() as {
        entry: string | null;
        storage_level: string | null;
        mode: string;
      };
      expect(row).toEqual({ entry: null, storage_level: null, mode: 'cloudflare' });
    } finally {
      sqlite.close();
    }
  });

  it('CHECK 不变式：connect 而 entry 为空 → 拒收；非法 mode → 拒收；connect + entry → 通过', () => {
    const sqlite = legacyCoreDb0011();
    try {
      apply0012(sqlite);
      expect(() =>
        sqlite
          .prepare('INSERT INTO module_registry (id, enabled, manifest_json, mode, entry) VALUES (?, 1, ?, ?, ?)')
          .run('bad_connect', '{}', 'connect', null),
      ).toThrow(/CHECK/i);
      expect(() =>
        sqlite
          .prepare('INSERT INTO module_registry (id, enabled, manifest_json, mode) VALUES (?, 1, ?, ?)')
          .run('bad_mode', '{}', 'quantum'),
      ).toThrow(/CHECK/i);
      sqlite
        .prepare('INSERT INTO module_registry (id, enabled, manifest_json, mode, entry) VALUES (?, 1, ?, ?, ?)')
        .run('good_connect', '{}', 'connect', 'https://team.example.com/m/hello/');
      const modes = sqlite
        .prepare('SELECT id, mode FROM module_registry ORDER BY id')
        .all() as Array<{ id: string; mode: string }>;
      expect(modes).toEqual([
        { id: 'good_connect', mode: 'connect' },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('PG 变体与 SQLite 同构（#103①：可移植子集重合处共用，分歧前防漂移）', () => {
    const core = readFileSync(
      fileURLToPath(new URL('../migrations/core/0012_registry_provisioning.sql', import.meta.url)),
      'utf8',
    );
    const pg = readFileSync(
      fileURLToPath(new URL('../migrations/pg/0012_registry_provisioning.pg.sql', import.meta.url)),
      'utf8',
    );
    const stmts = (text: string) =>
      text
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
    expect(stmts(pg)).toEqual(stmts(core));
  });
});

/**
 * #349 0013 credential_hash：硬性走「存量老库升级」路径——0001-0012 已应用、种既有行
 * 后再跑 0013（createCoreDb 是全新库，测不到升级语义）。
 */
function legacyCoreDb0012(): DatabaseSync {
  const dir = fileURLToPath(new URL('../migrations/core/', import.meta.url));
  const sqlite = new DatabaseSync(':memory:');
  const applied = readdirSync(dir)
    .map((file) => ({ file, prefix: /^(\d{4})_/.exec(file)?.[1] }))
    .filter(({ file, prefix }) => prefix !== undefined && Number(prefix) <= 12 && file.endsWith('.sql'))
    .sort((a, b) => a.file.localeCompare(b.file));
  for (const { file } of applied) {
    sqlite.exec(readFileSync(`${dir}/${file}`, 'utf8'));
  }
  return sqlite;
}

function apply0013(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(fileURLToPath(new URL('../migrations/core/0013_registry_credential.sql', import.meta.url)), 'utf8'));
}

describe('0013 credential_hash 列（老库 0001-0012 已应用 + 0013，#349）', () => {
  it('存量行升级：credential_hash 为 NULL，既有行不受影响', () => {
    const sqlite = legacyCoreDb0012();
    try {
      sqlite
        .prepare(
          "INSERT INTO module_registry (id, enabled, version, manifest_json, mode, entry) VALUES ('hello', 1, '0.1.0', '{}', 'connect', 'https://team.example.com/m/hello/')",
        )
        .run();

      apply0013(sqlite);

      const row = sqlite.prepare("SELECT mode, entry, credential_hash FROM module_registry WHERE id = 'hello'").get() as {
        mode: string;
        entry: string;
        credential_hash: string | null;
      };
      expect(row).toEqual({
        mode: 'connect',
        entry: 'https://team.example.com/m/hello/',
        credential_hash: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it('新列可写可空：记账写哈希、不写即 NULL；0012 CHECK 不因新迁移放松', () => {
    const sqlite = legacyCoreDb0012();
    try {
      apply0013(sqlite);
      const hash = 'c'.repeat(64);
      sqlite
        .prepare('INSERT INTO module_registry (id, enabled, manifest_json, mode, entry, credential_hash) VALUES (?, 0, ?, ?, ?, ?)')
        .run('pending', '{}', 'connect', 'https://team.example.com/m/pending/', hash);
      expect(
        sqlite.prepare("SELECT credential_hash FROM module_registry WHERE id = 'pending'").get(),
      ).toEqual({ credential_hash: hash });
      sqlite.prepare('INSERT INTO module_registry (id, enabled, manifest_json, credential_hash) VALUES (?, 1, ?, ?)').run('bare', '{}', 'd'.repeat(64));
      expect(
        sqlite.prepare("SELECT credential_hash FROM module_registry WHERE id = 'bare'").get(),
      ).toEqual({ credential_hash: 'd'.repeat(64) });
      // 反面：connect 而 entry 为空仍拒（0013 不动 0012 的构成定义）
      expect(() =>
        sqlite
          .prepare('INSERT INTO module_registry (id, enabled, manifest_json, mode, credential_hash) VALUES (?, 0, ?, ?, ?)')
          .run('bad_connect', '{}', 'connect', hash),
      ).toThrow(/CHECK/i);
    } finally {
      sqlite.close();
    }
  });

  it('PG 变体与 SQLite 同构（#103①：可移植子集重合处共用，分歧前防漂移）', () => {
    const core = readFileSync(
      fileURLToPath(new URL('../migrations/core/0013_registry_credential.sql', import.meta.url)),
      'utf8',
    );
    const pg = readFileSync(
      fileURLToPath(new URL('../migrations/pg/0013_registry_credential.pg.sql', import.meta.url)),
      'utf8',
    );
    const stmts = (text: string) =>
      text
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
    expect(stmts(pg)).toEqual(stmts(core));
  });
});

/**
 * #349 U5 0014 storage_level 两值收敛：硬性走「存量老库升级」路径——0001-0013 已应用、
 * 种旧值行后再跑 0014（createCoreDb 是全新库，测不到存量值映射语义）。
 * 0018 删列后 0014 仍只增不改：老库升级链（0001-0014 → … → 0018）照常可重放。
 */
function legacyCoreDb0013(): DatabaseSync {
  const dir = fileURLToPath(new URL('../migrations/core/', import.meta.url));
  const sqlite = new DatabaseSync(':memory:');
  const applied = readdirSync(dir)
    .map((file) => ({ file, prefix: /^(\d{4})_/.exec(file)?.[1] }))
    .filter(({ file, prefix }) => prefix !== undefined && Number(prefix) <= 13 && file.endsWith('.sql'))
    .sort((a, b) => a.file.localeCompare(b.file));
  for (const { file } of applied) {
    sqlite.exec(readFileSync(`${dir}/${file}`, 'utf8'));
  }
  return sqlite;
}

function apply0014(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(fileURLToPath(new URL('../migrations/core/0014_storage_level_two_values.sql', import.meta.url)), 'utf8'));
}

describe('0014 storage_level 两值收敛（老库 0001-0013 已应用 + 0014，#349 U5）', () => {
  it('存量值映射：dedicated/shared/core→core、external→self、NULL 不动', () => {
    const sqlite = legacyCoreDb0013();
    try {
      const seed = (id: string, level: string | null): void => {
        sqlite
          .prepare('INSERT INTO module_registry (id, enabled, version, manifest_json, storage_level) VALUES (?, 1, ?, ?, ?)')
          .run(id, '0.1.0', '{}', level);
      };
      seed('m-dedicated', 'dedicated');
      seed('m-shared', 'shared');
      seed('m-core', 'core');
      seed('m-external', 'external');
      seed('m-unset', null);

      apply0014(sqlite);

      const rows = sqlite
        .prepare('SELECT id, storage_level FROM module_registry ORDER BY id')
        .all() as Array<{ id: string; storage_level: string | null }>;
      expect(rows).toEqual([
        { id: 'm-core', storage_level: 'core' },
        { id: 'm-dedicated', storage_level: 'core' },
        { id: 'm-external', storage_level: 'self' },
        { id: 'm-shared', storage_level: 'core' },
        { id: 'm-unset', storage_level: null },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('重放幂等：首跑后无旧值行，再次 UPDATE 零命中（行值不变）', () => {
    const sqlite = legacyCoreDb0013();
    try {
      sqlite
        .prepare('INSERT INTO module_registry (id, enabled, version, manifest_json, storage_level) VALUES (?, 1, ?, ?, ?)')
        .run('m-external', '0.1.0', '{}', 'external');
      apply0014(sqlite);
      const after = sqlite.prepare("SELECT storage_level FROM module_registry WHERE id = 'm-external'").get();
      expect(after).toEqual({ storage_level: 'self' });
      apply0014(sqlite);
      expect(sqlite.prepare("SELECT storage_level FROM module_registry WHERE id = 'm-external'").get()).toEqual(after);
    } finally {
      sqlite.close();
    }
  });

  it('两值可写：core/self 落库（迁移后列接受新词表；旧值不再从正门产生，词表归 API zod）', () => {
    const sqlite = legacyCoreDb0013();
    try {
      apply0014(sqlite);
      sqlite
        .prepare('INSERT INTO module_registry (id, enabled, version, manifest_json, storage_level) VALUES (?, 1, ?, ?, ?)')
        .run('fresh', '0.1.0', '{}', 'self');
      sqlite
        .prepare('INSERT INTO module_registry (id, enabled, version, manifest_json, storage_level) VALUES (?, 1, ?, ?, ?)')
        .run('managed', '0.1.0', '{}', 'core');
      const rows = sqlite
        .prepare("SELECT id, storage_level FROM module_registry WHERE id IN ('fresh','managed') ORDER BY id")
        .all() as Array<{ id: string; storage_level: string }>;
      expect(rows).toEqual([
        { id: 'fresh', storage_level: 'self' },
        { id: 'managed', storage_level: 'core' },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('PG 变体与 SQLite 同构（#103①：可移植子集重合处共用，分歧前防漂移）', () => {
    const core = readFileSync(
      fileURLToPath(new URL('../migrations/core/0014_storage_level_two_values.sql', import.meta.url)),
      'utf8',
    );
    const pg = readFileSync(
      fileURLToPath(new URL('../migrations/pg/0014_storage_level_two_values.pg.sql', import.meta.url)),
      'utf8',
    );
    const stmts = (text: string) =>
      text
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
    expect(stmts(pg)).toEqual(stmts(core));
  });
});

/**
 * PR #421 0018 删 storage_level 列：0014 已收敛两值，0017 重建表仍带着它；落点改由
 * 部署环境提供（docs/modules.md §4.2）后列失去事实承载，接口面已删（PR #421），
 * 数据面对齐——硬性走「0017 建出的真表」路径：0001-0017 全应用后种行、再跑 0018。
 */
function legacyCoreDb0017(): DatabaseSync {
  const dir = fileURLToPath(new URL('../migrations/core/', import.meta.url));
  const sqlite = new DatabaseSync(':memory:');
  const applied = readdirSync(dir)
    .map((file) => ({ file, prefix: /^(\d{4})_/.exec(file)?.[1] }))
    .filter(({ file, prefix }) => prefix !== undefined && Number(prefix) <= 17 && file.endsWith('.sql'))
    .sort((a, b) => a.file.localeCompare(b.file));
  for (const { file } of applied) {
    sqlite.exec(readFileSync(`${dir}/${file}`, 'utf8'));
  }
  return sqlite;
}

function apply0018(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(fileURLToPath(new URL('../migrations/core/0018_drop_storage_level.sql', import.meta.url)), 'utf8'));
}

describe('0018 删 storage_level 列（老库 0001-0017 已应用 + 0018，PR #421）', () => {
  it('删列后表结构无 storage_level，既有行数据不受影响', () => {
    const sqlite = legacyCoreDb0017();
    try {
      // 0017 建出的表带着 storage_level（可写两值）；种一行带值的行，验证删列不伤同行其他列
      sqlite
        .prepare("INSERT INTO module_registry (id, enabled, version, manifest_json, storage_level, mode, entry) VALUES ('hello', 1, '1.0.0', '{}', 'core', 'connect', 'https://team.example.com/m/hello/')")
        .run();
      const before = sqlite.prepare("SELECT storage_level FROM module_registry WHERE id = 'hello'").get();
      expect(before).toEqual({ storage_level: 'core' });

      apply0018(sqlite);

      const cols = (sqlite.prepare('PRAGMA table_info(module_registry)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).not.toContain('storage_level');
      // 同行其余列原样保留（删列只丢本列）
      const row = sqlite.prepare("SELECT id, enabled, version, mode, entry, credential_hash, config_values, lifecycle FROM module_registry WHERE id = 'hello'").get() as Record<string, unknown>;
      expect(row).toMatchObject({
        id: 'hello',
        enabled: 1,
        version: '1.0.0',
        mode: 'connect',
        entry: 'https://team.example.com/m/hello/',
        lifecycle: 'pending',
      });
    } finally {
      sqlite.close();
    }
  });

  it('旧写入面翻车：INSERT/UPDATE/SELECT storage_level 都报错（列真没了，不是改了名）', () => {
    const sqlite = legacyCoreDb0017();
    try {
      apply0018(sqlite);
      expect(() =>
        sqlite.prepare("INSERT INTO module_registry (id, enabled, manifest_json, storage_level) VALUES ('x', 1, '{}', 'core')").run(),
      ).toThrow(/storage_level/);
      expect(() =>
        sqlite.prepare("UPDATE module_registry SET storage_level = 'core' WHERE id = 'x'").run(),
      ).toThrow(/storage_level/);
      expect(() => sqlite.prepare('SELECT storage_level FROM module_registry').all()).toThrow(/storage_level/);
    } finally {
      sqlite.close();
    }
  });

  it('新写入面可用：删列后 upsert 七列照常（与 control-plane SQL 单点同形状）', () => {
    const sqlite = legacyCoreDb0017();
    try {
      apply0018(sqlite);
      sqlite
        .prepare("INSERT INTO module_registry (id, enabled, version, manifest_json, mode, entry, credential_hash) VALUES ('fresh', 1, '1.0.0', '{}', 'direct', NULL, NULL)")
        .run();
      expect(sqlite.prepare("SELECT id, mode FROM module_registry WHERE id = 'fresh'").get()).toEqual({ id: 'fresh', mode: 'direct' });
    } finally {
      sqlite.close();
    }
  });
});

/**
 * #349 0016 lifecycle：硬性走「存量老库升级」路径——0001-0015 已应用、种既有行后再跑
 * 0016（createCoreDb 是全新库，测不到 enabled → lifecycle 的回填语义）。
 */
function legacyCoreDb0015(): DatabaseSync {
  const dir = fileURLToPath(new URL('../migrations/core/', import.meta.url));
  const sqlite = new DatabaseSync(':memory:');
  const applied = readdirSync(dir)
    .map((file) => ({ file, prefix: /^(\d{4})_/.exec(file)?.[1] }))
    .filter(({ file, prefix }) => prefix !== undefined && Number(prefix) <= 15 && file.endsWith('.sql'))
    .sort((a, b) => a.file.localeCompare(b.file));
  for (const { file } of applied) {
    sqlite.exec(readFileSync(`${dir}/${file}`, 'utf8'));
  }
  return sqlite;
}

function apply0016(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(fileURLToPath(new URL('../migrations/core/0016_registry_lifecycle.sql', import.meta.url)), 'utf8'));
}

describe('0016 lifecycle 列（老库 0001-0015 已应用 + 0016，#349）', () => {
  it('存量行升级：enabled=1 → active、enabled=0 → disabled，其余列不动', () => {
    const sqlite = legacyCoreDb0015();
    try {
      sqlite
        .prepare("INSERT INTO module_registry (id, enabled, version, manifest_json, credential_hash) VALUES ('live', 1, '1.0.0', '{}', ?)")
        .run('a'.repeat(64));
      sqlite
        .prepare("INSERT INTO module_registry (id, enabled, version, manifest_json) VALUES ('off', 0, '1.0.0', '{}')")
        .run();

      apply0016(sqlite);

      const rows = sqlite
        .prepare('SELECT id, enabled, lifecycle FROM module_registry ORDER BY id')
        .all() as Array<{ id: string; enabled: number; lifecycle: string }>;
      expect(rows).toEqual([
        { id: 'live', enabled: 1, lifecycle: 'active' },
        { id: 'off', enabled: 0, lifecycle: 'disabled' },
      ]);
      expect(
        sqlite.prepare("SELECT credential_hash FROM module_registry WHERE id = 'live'").get(),
      ).toEqual({ credential_hash: 'a'.repeat(64) });
    } finally {
      sqlite.close();
    }
  });

  it('新行缺省 pending（NOT NULL）：直写不留下 NULL 第五态；三值可写', () => {
    const sqlite = legacyCoreDb0015();
    try {
      apply0016(sqlite);
      sqlite.prepare("INSERT INTO module_registry (id, enabled, manifest_json) VALUES ('fresh', 0, '{}')").run();
      expect(sqlite.prepare("SELECT lifecycle FROM module_registry WHERE id = 'fresh'").get()).toEqual({
        lifecycle: 'pending',
      });
      for (const lifecycle of ['pending', 'active', 'disabled']) {
        sqlite
          .prepare('INSERT INTO module_registry (id, enabled, lifecycle, manifest_json) VALUES (?, 1, ?, ?)')
          .run(`m-${lifecycle}`, lifecycle, '{}');
      }
      const rows = sqlite
        .prepare("SELECT id, lifecycle FROM module_registry WHERE id LIKE 'm-%' ORDER BY lifecycle")
        .all() as Array<{ id: string; lifecycle: string }>;
      expect(rows.map((row) => row.lifecycle)).toEqual(['active', 'disabled', 'pending']);
    } finally {
      sqlite.close();
    }
  });

  it('PG 变体与 SQLite 同构（#103①：可移植子集重合处共用，分歧前防漂移）', () => {
    const core = readFileSync(
      fileURLToPath(new URL('../migrations/core/0016_registry_lifecycle.sql', import.meta.url)),
      'utf8',
    );
    const pg = readFileSync(
      fileURLToPath(new URL('../migrations/pg/0016_registry_lifecycle.pg.sql', import.meta.url)),
      'utf8',
    );
    const stmts = (text: string) =>
      text
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
    expect(stmts(pg)).toEqual(stmts(core));
  });
});

/**
 * #369 0017 mode 两值收敛：SQLite 只能重建表、PG 有 ALTER TABLE ... DROP/ADD CONSTRAINT
 * ——**方言政策（#103①）的第一次真分歧**。语句列表不再一一对应，同构断言改为
 * 「两方言逻辑等价的可验证部分」：同一映射、同一值域、同一构成定义。
 */
describe('0017 mode 两值收敛（#369）', () => {
  const read = (rel: string) =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .replace(/\s+/g, ' ');

  it('PG 变体与 SQLite 逻辑等价（首次真分歧：重建表 vs 原地改约束）', () => {
    const core = read('../migrations/core/0017_registry_mode_two_values.sql');
    const pg = read('../migrations/pg/0017_registry_mode_two_values.pg.sql');
    for (const text of [core, pg]) {
      // 同一映射：connect 不动，cloudflare / docker 归 direct
      expect(text).toContain("CASE mode WHEN 'connect' THEN 'connect' ELSE 'direct' END");
      // 同一值域：direct / connect 两值
      expect(text).toContain("mode IN ('direct', 'connect')");
      // 同一构成定义：connect 必须有 entry（0012 的 CHECK 语义不放松）
      expect(text).toContain("mode != 'connect' OR entry IS NOT NULL");
    }
    // 分歧点各自成立：SQLite 重建表换 CHECK；PG 按 pg_constraint 查旧匿名 CHECK 后原地换约束
    expect(core).toContain('CREATE TABLE module_registry_new');
    expect(pg).toContain('ADD CONSTRAINT module_registry_mode_two_values');
  });
});
