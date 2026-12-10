-- SPDX-License-Identifier: AGPL-3.0-only
-- 0005_message_blocks.sql 的 PostgreSQL 形态（#422 双跑）：表与索引逐字一致；
-- 触发器换成 PL/pgSQL（SQLite 的 `BEGIN … RAISE(ABORT, …)` 写法 PG 不接受），
-- `json_each(NEW.attachment_keys)` → `jsonb_array_elements_text(NEW.attachment_keys::jsonb)`。
-- Ordered encrypted content lives beside messages so the applied messages table never needs a destructive rewrite.
CREATE TABLE IF NOT EXISTS message_block_payloads (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  content_blocks TEXT NOT NULL,
  attachment_keys TEXT
);
CREATE TABLE IF NOT EXISTS message_attachments (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  PRIMARY KEY (message_id, object_key)
);
CREATE INDEX IF NOT EXISTS idx_message_attachments_key ON message_attachments(object_key, message_id);

CREATE OR REPLACE FUNCTION chat_tg_validate_message_blocks_attachments() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.attachment_keys IS NOT NULL AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(NEW.attachment_keys::jsonb) AS item(value)
    WHERE NOT EXISTS (
        SELECT 1 FROM uploaded_files uf
        JOIN messages m ON m.id = NEW.message_id
        WHERE uf.object_key = item.value AND uf.owner_user_id = m.sender_id
      )
      OR EXISTS (SELECT 1 FROM pending_r2_delete WHERE object_key = item.value)
  ) THEN
    RAISE EXCEPTION 'r2_local_object_unavailable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS validate_message_blocks_attachments ON message_block_payloads;
CREATE TRIGGER validate_message_blocks_attachments
BEFORE INSERT ON message_block_payloads
FOR EACH ROW EXECUTE FUNCTION chat_tg_validate_message_blocks_attachments();

CREATE OR REPLACE FUNCTION chat_tg_index_message_blocks_attachments() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO message_attachments (message_id, object_key)
  SELECT NEW.message_id, value
  FROM jsonb_array_elements_text(NEW.attachment_keys::jsonb) AS item(value)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS index_message_blocks_attachments ON message_block_payloads;
CREATE TRIGGER index_message_blocks_attachments
AFTER INSERT ON message_block_payloads
FOR EACH ROW
WHEN (NEW.attachment_keys IS NOT NULL)
EXECUTE FUNCTION chat_tg_index_message_blocks_attachments();

CREATE OR REPLACE FUNCTION chat_tg_queue_recalled_blocks() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO pending_r2_delete (object_key)
  SELECT object_key FROM message_attachments WHERE message_id = NEW.id
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS queue_recalled_blocks ON messages;
CREATE TRIGGER queue_recalled_blocks
AFTER UPDATE OF deleted_at ON messages
FOR EACH ROW
WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION chat_tg_queue_recalled_blocks();

CREATE OR REPLACE FUNCTION chat_tg_queue_deleted_blocks() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO pending_r2_delete (object_key)
  SELECT object_key FROM message_attachments WHERE message_id = OLD.id
  ON CONFLICT DO NOTHING;
  DELETE FROM message_attachments WHERE message_id = OLD.id;
  DELETE FROM message_block_payloads WHERE message_id = OLD.id;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS queue_deleted_blocks ON messages;
CREATE TRIGGER queue_deleted_blocks
BEFORE DELETE ON messages
FOR EACH ROW EXECUTE FUNCTION chat_tg_queue_deleted_blocks();
