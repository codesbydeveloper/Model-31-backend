-- Job 3 Step 1: Social Billboard multi-rep tracking.
-- Salespeople get rep_code (REP_01…) + is_active.
-- Leads get source_code (REP_01 / DEALER) + locked.
-- assigned salesperson = existing leads.salesperson_id (no duplicate column).
-- dealerships.next_rep_seq ensures REP codes are never reused (Rule B).

SET @db := DATABASE();

-- users.rep_code
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'rep_code'
    ),
    'SELECT 1',
    'ALTER TABLE users ADD COLUMN rep_code VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL AFTER salesperson_id'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- users.is_active (billboard routing; Inactive = new leads go to dealership pool)
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'is_active'
    ),
    'SELECT 1',
    'ALTER TABLE users ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER rep_code'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Unique rep_code per dealership (NULLs allowed for non-sales roles)
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND INDEX_NAME = 'users_dealership_rep_code_unique'
    ),
    'SELECT 1',
    'ALTER TABLE users ADD UNIQUE KEY users_dealership_rep_code_unique (dealership_id, rep_code)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- leads.source_code (REP_01 / DEALER / null)
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'source_code'
    ),
    'SELECT 1',
    'ALTER TABLE leads ADD COLUMN source_code VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL AFTER salesperson_id'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- leads.locked (1 = buyer phone locked to salesperson_id)
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'locked'
    ),
    'SELECT 1',
    'ALTER TABLE leads ADD COLUMN locked TINYINT(1) NOT NULL DEFAULT 0 AFTER source_code'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'leads' AND INDEX_NAME = 'leads_source_code'
    ),
    'SELECT 1',
    'ALTER TABLE leads ADD KEY leads_source_code (dealership_id, source_code)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'leads' AND INDEX_NAME = 'leads_locked'
    ),
    'SELECT 1',
    'ALTER TABLE leads ADD KEY leads_locked (dealership_id, locked, salesperson_id)'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Never-reuse counter for REP_XX (Rule B / Test 12)
SET @sql := (
  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'dealerships' AND COLUMN_NAME = 'next_rep_seq'
    ),
    'SELECT 1',
    'ALTER TABLE dealerships ADD COLUMN next_rep_seq INT NOT NULL DEFAULT 1 AFTER sms_a2p_status'
  )
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
