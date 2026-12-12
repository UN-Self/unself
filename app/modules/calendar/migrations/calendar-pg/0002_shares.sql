-- SPDX-License-Identifier: AGPL-3.0-only
-- 0.5.0：每人独立日历。事件表加分享令牌与被替换指针，另建参与/订阅关系表。
-- 语义（见 issue 讨论）：
--   * 改一条事件 = 发布一条新事件：旧行 status='replaced'、replaced_by=新行 id，版本不叠加；
--   * 可见性 = 我发布的（organizer_id=我）∪ 我接受了的（shares.state='accepted'）；
--   * 发布者删除 = 软删；参与者删除 = 只删自己那条 share，不动物件行。

ALTER TABLE calendar_events ADD COLUMN share_token TEXT;
ALTER TABLE calendar_events ADD COLUMN replaced_by TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS calendar_events_share_token_idx
  ON calendar_events (share_token);

-- 参与/订阅关系：谁被邀请过、什么态度。邀请与分享链接都落这张表。
-- state: pending（待同意）/ accepted（接受）/ declined（拒绝）
CREATE TABLE IF NOT EXISTS calendar_event_shares (
  event_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  invited_at BIGINT NOT NULL,
  responded_at BIGINT,
  PRIMARY KEY (event_id, user_id)
);

CREATE INDEX IF NOT EXISTS calendar_event_shares_user_idx
  ON calendar_event_shares (user_id, state);
