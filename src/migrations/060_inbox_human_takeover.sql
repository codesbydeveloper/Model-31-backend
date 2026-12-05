-- Screen 2 Inbox: per-lead Human Takeover + message channel (sms/email).

SET @db := DATABASE();

-- leads.human_takeover (AI stops auto-replies when ON)
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'human_takeover'
    ),
    'SELECT 1',
    'ALTER TABLE leads ADD COLUMN human_takeover TINYINT(1) NOT NULL DEFAULT 0 AFTER on_lot_at'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- conversation_messages.channel: sms | email (nullable for older rows)
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'conversation_messages' AND COLUMN_NAME = 'channel'
    ),
    'SELECT 1',
    'ALTER TABLE conversation_messages ADD COLUMN channel VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL AFTER sender_type'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
