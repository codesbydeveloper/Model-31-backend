-- Super Admin dealers: status Inactive | Demo | Live, group_tag, archive (soft delete).

SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'group_tag'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN group_tag VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'archived_at'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN archived_at DATETIME NULL'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND INDEX_NAME = 'dealerships_group_tag'
    ),
    'SELECT 1',
    'CREATE INDEX dealerships_group_tag ON dealerships (group_tag)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND INDEX_NAME = 'dealerships_archived_at'
    ),
    'SELECT 1',
    'CREATE INDEX dealerships_archived_at ON dealerships (archived_at)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

ALTER TABLE dealerships
  MODIFY COLUMN status VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'Live';

UPDATE dealerships SET status = 'Live' WHERE status IN ('Active', 'active', 'live', 'LIVE');
UPDATE dealerships SET status = 'Demo' WHERE status IN ('demo', 'DEMO');
UPDATE dealerships SET status = 'Inactive' WHERE status IN ('inactive', 'INACTIVE');
