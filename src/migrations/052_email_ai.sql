-- Email AI fields on the existing dealership. Same dealer id.
-- Manager cell and email already exist (sms_manager_mobile, sms_manager_email).
-- Twilio columns are already nullable, so a dealer can be email-only with no keys.

SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'plan_type'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN plan_type VARCHAR(20) NULL AFTER sms_manager_email'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'email_ai_enabled'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN email_ai_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER plan_type'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'inbound_email'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN inbound_email VARCHAR(191) NULL AFTER email_ai_enabled'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'last_synced_at'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN last_synced_at DATETIME NULL AFTER inbound_email'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'signup_at'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN signup_at DATETIME NULL AFTER last_synced_at'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND INDEX_NAME = 'dealerships_inbound_email'
    ),
    'SELECT 1',
    'CREATE UNIQUE INDEX dealerships_inbound_email ON dealerships (inbound_email)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE dealerships
SET plan_type = 'full'
WHERE sms_provider IS NOT NULL
  AND sms_phone_number IS NOT NULL
  AND (plan_type IS NULL OR plan_type = '');
