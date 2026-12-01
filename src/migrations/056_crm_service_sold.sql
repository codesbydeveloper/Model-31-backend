-- CRM ADF write-back, service inbox, manager alert phones, portal provider ids.

SET @db := DATABASE();

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'crm_adf_email'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN crm_adf_email VARCHAR(191) NULL AFTER sms_manager_email'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'service_inbound_email'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN service_inbound_email VARCHAR(191) NULL AFTER inbound_email'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'sales_alert_phones'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN sales_alert_phones TEXT NULL AFTER sms_manager_mobile'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND INDEX_NAME = 'dealerships_service_inbound_email'
    ),
    'SELECT 1',
    'CREATE UNIQUE INDEX dealerships_service_inbound_email ON dealerships (service_inbound_email)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'provider_source'
    ),
    'SELECT 1',
    'ALTER TABLE leads ADD COLUMN provider_source VARCHAR(100) NULL AFTER source'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'provider_lead_id'
    ),
    'SELECT 1',
    'ALTER TABLE leads ADD COLUMN provider_lead_id VARCHAR(100) NULL AFTER provider_source'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- service_inbound_email is minted in emailAiService on Screen 1 activate / load.
