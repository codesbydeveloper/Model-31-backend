-- Repeat-caller lookup: dealer + caller + start time.

SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'voice_calls' AND INDEX_NAME = 'voice_calls_dealer_from_started'
    ),
    'SELECT 1',
    'ALTER TABLE voice_calls ADD INDEX voice_calls_dealer_from_started (dealership_id, from_number, started_at)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
