-- Per-call booking memory. Remembers name, phone, and day/time already collected
-- during the call so the AI never asks the same booking question twice.

SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'voice_calls' AND COLUMN_NAME = 'booking_stage'
    ),
    'SELECT 1',
    'ALTER TABLE voice_calls ADD COLUMN booking_stage VARCHAR(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'voice_calls' AND COLUMN_NAME = 'booking_memory'
    ),
    'SELECT 1',
    'ALTER TABLE voice_calls ADD COLUMN booking_memory TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
