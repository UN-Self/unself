-- 0010 附件清理引用守卫（#347）的 PostgreSQL 形态（#422 双跑）：口径与 SQLite 侧逐条一致。
-- 撤回/硬删入待删清单前，排除仍被其他存活消息引用的 key（messages.attachment_key ∪ message_attachments）。
-- 守卫口径与 gc.js findReferencedKeys 一致；纯附件消息（无 blocks）本触发器不涉及，行为不变。

CREATE OR REPLACE FUNCTION chat_tg_queue_recalled_blocks() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO pending_r2_delete (object_key)
  SELECT ma.object_key FROM message_attachments ma
  WHERE ma.message_id = NEW.id
    AND NOT EXISTS (
      SELECT 1 FROM messages m2
      WHERE m2.id <> NEW.id AND m2.deleted_at IS NULL
        AND (m2.attachment_key = ma.object_key
          OR m2.id IN (SELECT message_id FROM message_attachments WHERE object_key = ma.object_key))
    )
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
  SELECT ma.object_key FROM message_attachments ma
  WHERE ma.message_id = OLD.id
    AND NOT EXISTS (
      SELECT 1 FROM messages m2
      WHERE m2.id <> OLD.id AND m2.deleted_at IS NULL
        AND (m2.attachment_key = ma.object_key
          OR m2.id IN (SELECT message_id FROM message_attachments WHERE object_key = ma.object_key))
    )
  ON CONFLICT DO NOTHING;
  DELETE FROM message_attachments WHERE message_id = OLD.id;
  DELETE FROM message_block_payloads WHERE message_id = OLD.id;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS queue_deleted_blocks ON messages;
CREATE TRIGGER queue_deleted_blocks
BEFORE DELETE ON messages
FOR EACH ROW EXECUTE FUNCTION chat_tg_queue_deleted_blocks();
