
// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
} from 'jose';
import { createSqliteD1 } from '@unself/sdk/host';

import app from '../src/index';
import type { Bindings } from '../src/index';

type TestEnvironment = Bindings & { DB: NonNullable<Bindings['DB']> };
const databases: ReturnType<typeof createSqliteD1>[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  vi.unstubAllGlobals();
});

let privateKey: CryptoKey;
let kid: string;

async function makeToken(
  overrides: Record<string, unknown> = {},
): Promise<string> {
  return new SignJWT({
    iss: 'https://core.example',
    sub: 'user-001',
    aud: 'calendar',
    ...overrides,
  })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

async function envFor(): Promise<TestEnvironment> {
  const pair = await generateKeyPair('ES256', { extractable: true });
  privateKey = pair.privateKey;

  const publicJwk = await exportJWK(pair.publicKey);
  kid = await calculateJwkThumbprint(publicJwk);

  const sqlite = createSqliteD1({ path: ':memory:' });
  databases.push(sqlite);
  sqlite.raw.exec(readFileSync(
    fileURLToPath(new URL('../migrations/calendar/0001_events.sql', import.meta.url)),
    'utf8',
  ));

  return {
    DB: sqlite.db as unknown as NonNullable<Bindings['DB']>,
    CORE_JWKS_JSON: JSON.stringify({
      keys: [{ ...publicJwk, kid, use: 'sig', alg: 'ES256' }],
    }),
  };
}

describe('module-calendar events API', () => {
  it('新增日程成功并自动生成日程信息', async () => {
    const env = await envFor();
    const token = await makeToken();

    const res = await app.request(
      'https://m.example/api/events',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: '项目会议',
          description: '讨论项目进度',
          location: '会议室',
          start_time: '2026-11-16T09:00:00+08:00',
          end_time: '2026-11-16T10:00:00+08:00',
        }),
      },
      env,
    );

    expect(res.status).toBe(201);

    const body = await res.json() as {
      event: {
        id: string;
        title: string;
        creator_id: string;
        created_at: string;
        start_time: string;
        end_time: string;
      };
    };

    expect(body.event.id).toBeTruthy();
    expect(body.event.title).toBe('项目会议');
    expect(body.event.creator_id).toBe('user-001');
    expect(Number.isNaN(Date.parse(body.event.created_at))).toBe(false);
    expect(body.event.start_time).toBe('2026-11-16T01:00:00.000Z');
    expect(body.event.end_time).toBe('2026-11-16T02:00:00.000Z');

    const stored = await env.DB.prepare('SELECT id FROM calendar_events WHERE id = ?')
      .bind(body.event.id)
      .first<{ id: string }>();
    expect(stored?.id).toBe(body.event.id);
  });

  it('缺少 Token 时返回 401', async () => {
    const env = await envFor();

    const res = await app.request(
      'https://m.example/api/events',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: '项目会议',
          start_time: '2026-11-16T09:00:00+08:00',
          end_time: '2026-11-16T10:00:00+08:00',
        }),
      },
      env,
    );

    expect(res.status).toBe(401);
  });

  it('错误 audience 的 Token 返回 401', async () => {
    const env = await envFor();
    const token = await makeToken({ aud: 'other-module' });

    const res = await app.request(
      'https://m.example/api/events',
      { headers: { authorization: `Bearer ${token}` } },
      env,
    );

    expect(res.status).toBe(401);
  });

  it('标题为空时返回 400', async () => {
    const env = await envFor();
    const token = await makeToken();

    const res = await app.request(
      'https://m.example/api/events',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: '   ',
          start_time: '2026-11-16T09:00:00+08:00',
          end_time: '2026-11-16T10:00:00+08:00',
        }),
      },
      env,
    );

    expect(res.status).toBe(400);
  });

  it('开始时间晚于结束时间时返回 400', async () => {
    const env = await envFor();
    const token = await makeToken();

    const res = await app.request(
      'https://m.example/api/events',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: '错误日程',
          start_time: '2026-11-16T11:00:00+08:00',
          end_time: '2026-11-16T10:00:00+08:00',
        }),
      },
      env,
    );

    expect(res.status).toBe(400);
  });

  it('查询日程成功并按开始时间排序', async () => {
    const env = await envFor();
    const token = await makeToken();
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };

    for (const [title, start, end] of [
      ['第二个日程', '2026-11-16T11:00:00+08:00', '2026-11-16T12:00:00+08:00'],
      ['第一个日程', '2026-11-16T09:00:00+08:00', '2026-11-16T10:00:00+08:00'],
    ]) {
      await app.request(
        'https://m.example/api/events',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            title,
            start_time: start,
            end_time: end,
          }),
        },
        env,
      );
    }

    const res = await app.request(
      'https://m.example/api/events',
      { headers },
      env,
    );

    expect(res.status).toBe(200);

    const body = await res.json() as {
      events: Array<{ title: string }>;
    };

    expect(body.events.map((event) => event.title)).toEqual([
      '第一个日程',
      '第二个日程',
    ]);
  });

  it('本地 SQLite D1 绑定持久化日程且不调用 Core KV API', async () => {
    const env = await envFor();
    const token = await makeToken();
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(null, { status: 500 });
    });

    const created = await app.request(
      'https://calendar.internal/api/events',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: '本地容器日程',
          start_time: '2026-11-16T09:00:00+08:00',
          end_time: '2026-11-16T10:00:00+08:00',
        }),
      },
      env,
    );
    expect(created.status).toBe(201);

    const listed = await app.request(
      'https://calendar.internal/api/events',
      { headers: { authorization: `Bearer ${token}` } },
      env,
    );
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { events: Array<{ title: string }> };
    expect(body.events.map((event) => event.title)).toEqual(['本地容器日程']);
    expect(calls).toEqual([]);
  });
});
