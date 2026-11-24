-- One 48-hour reminder per email-only dealership. Empty until that email is sent.

SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'email_reminder_sent_at'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN email_reminder_sent_at DATETIME NULL AFTER signup_at'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
