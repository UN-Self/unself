-- SPDX-License-Identifier: AGPL-3.0-only
-- calendar 迁移的 PostgreSQL 形态（#422 双跑）：与 migrations/calendar/0001_events.sql 逐表、
-- 逐索引一一对应，语义等价。业务 SQL 落在 SQLite / PG 公共子集上（时间一律 UTC 毫秒整数、
-- JSON 存文本），所以两边 DDL 只差文法上不可能同写的部分——本文件目前没有这类差异。
-- 差异只有一处文法：毫秒时间戳列 SQLite 的 INTEGER 是 64 位，PG 的 INTEGER 是 32 位（上限约 2.1e9，
-- 装不下 epoch 毫秒）——这些列在 PG 侧写 BIGINT。实测 PG 17.12：写 int4 会以 22003「value out of
-- range」拒收。
-- 记账规则同 SQLite 侧：整份文件成功才记账，按文件名跳过（账本 calendar_migrations，schema 内独立）。

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  location TEXT,
  start_at BIGINT NOT NULL,
  end_at BIGINT NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL,
  organizer_id TEXT NOT NULL,
  response_state TEXT,
  rrule TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed',
  version INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS calendar_events_uid_idx
  ON calendar_events (uid);

CREATE INDEX IF NOT EXISTS calendar_events_organizer_idx
  ON calendar_events (organizer_id);

CREATE INDEX IF NOT EXISTS calendar_events_start_idx
  ON calendar_events (start_at);

CREATE TABLE IF NOT EXISTS calendar_event_changes (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT,
  from_version INTEGER NOT NULL,
  to_version INTEGER NOT NULL,
  changed_fields TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS calendar_event_changes_created_idx
  ON calendar_event_changes (created_at, id);

CREATE INDEX IF NOT EXISTS calendar_event_changes_event_idx
  ON calendar_event_changes (event_id, created_at);

-- iCal 订阅令牌：每用户最多一个，只存 SHA-256 哈希（PR #389 收口）
CREATE TABLE IF NOT EXISTS calendar_feed_tokens (
  user_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at BIGINT NOT NULL
);
