-- SPDX-License-Identifier: AGPL-3.0-only
-- 日历改功能：日程主表 + iCal 订阅令牌表
-- 时间字段存 UTC 毫秒（INTEGER）
-- 迁移只增不改：已执行过的文件不能修改（改了也不会重跑）
-- 模块未发版，查询/订阅能力（PR #389 收口）所需表并入本文件，不另开 0002/0003

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  location TEXT,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL,
  organizer_id TEXT NOT NULL,
  response_state TEXT,
  rrule TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS calendar_events_uid_idx
  ON calendar_events (uid);

CREATE INDEX IF NOT EXISTS calendar_events_organizer_idx
  ON calendar_events (organizer_id);

CREATE INDEX IF NOT EXISTS calendar_events_start_idx
  ON calendar_events (start_at);

-- iCal 订阅令牌：每用户最多一个，只存 SHA-256 哈希（PR #389 收口）
CREATE TABLE IF NOT EXISTS calendar_feed_tokens (
  user_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
