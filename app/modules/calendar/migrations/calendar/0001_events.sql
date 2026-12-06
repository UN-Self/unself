-- SPDX-License-Identifier: AGPL-3.0-only
-- Calendar events are stored in the module's dedicated database, never in module_kv.
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS calendar_events_start_time_idx
  ON calendar_events (start_time, id);
