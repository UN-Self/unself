-- 0009 转发附件归属放宽（#347）的 PostgreSQL 形态（#422 双跑）：口径与 SQLite 侧逐条一致。
-- 转发副本（source = 'forward'）的附件仍属原作者，触发器不得要求 owner = 副本 sender。
-- 涉及两个触发器（0001/0005 建）：messages 插入校验、message_block_payloads 插入校验。
-- owner 兜底只对转发行（source = 'forward'）豁免；pending_r2_delete 检查同样只豁免转发行。

CREATE OR REPLACE FUNCTION chat_tg_prevent_pending_message_attachment_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.attachment_key IS NOT NULL AND (
    (
      NEW.sender_kind = 'local'
      AND NOT EXISTS (
        SELECT 1
        FROM uploaded_files
        WHERE object_key = NEW.attachment_key
          AND (NEW.source = 'forward' OR owner_user_id = NEW.sender_id)
          AND (
            NEW.source = 'forward'
            OR NOT EXISTS (
              SELECT 1 FROM pending_r2_delete
              WHERE pending_r2_delete.object_key = uploaded_files.object_key
            )
          )
      )
    )
    OR (
      NEW.sender_kind = 'external'
      AND EXISTS (
        SELECT 1 FROM pending_r2_delete
        WHERE object_key = NEW.attachment_key
      )
    )
  ) THEN
    RAISE EXCEPTION 'r2_local_object_unavailable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS prevent_pending_message_attachment_insert ON messages;
CREATE TRIGGER prevent_pending_message_attachment_insert
BEFORE INSERT ON messages
FOR EACH ROW EXECUTE FUNCTION chat_tg_prevent_pending_message_attachment_insert();

CREATE OR REPLACE FUNCTION chat_tg_validate_message_blocks_attachments() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.attachment_keys IS NOT NULL AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(NEW.attachment_keys::jsonb) AS item(value)
    JOIN messages m ON m.id = NEW.message_id
    WHERE NOT EXISTS (SELECT 1 FROM uploaded_files uf WHERE uf.object_key = item.value)
      OR (
        m.source <> 'forward'
        AND (
          NOT EXISTS (
            SELECT 1 FROM uploaded_files uf2
            WHERE uf2.object_key = item.value AND uf2.owner_user_id = m.sender_id
          )
          OR EXISTS (SELECT 1 FROM pending_r2_delete WHERE object_key = item.value)
        )
      )
  ) THEN
    RAISE EXCEPTION 'r2_local_object_unavailable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS validate_message_blocks_attachments ON message_block_payloads;
CREATE TRIGGER validate_message_blocks_attachments
BEFORE INSERT ON message_block_payloads
FOR EACH ROW EXECUTE FUNCTION chat_tg_validate_message_blocks_attachments();
