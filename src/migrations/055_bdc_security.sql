-- Safety layer: versioned inventory ingestion, quarantine, locks, audit, AI pause.

CREATE TABLE IF NOT EXISTS ingestion_batches (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  file_checksum CHAR(64) NOT NULL,
  source_type VARCHAR(30) NOT NULL,
  source_name VARCHAR(255) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PROCESSING',
  total_rows INT NOT NULL DEFAULT 0,
  accepted_rows INT NOT NULL DEFAULT 0,
  quarantined_rows INT NOT NULL DEFAULT 0,
  duplicate_rows INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uix_dealer_checksum (dealership_id, file_checksum),
  KEY idx_batches_dealer_status (dealership_id, status)
);

CREATE TABLE IF NOT EXISTS inventory_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  batch_id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  vin VARCHAR(17) NOT NULL,
  stock_number VARCHAR(50) NULL,
  year INT NULL,
  make VARCHAR(50) NULL,
  model VARCHAR(50) NULL,
  trim_level VARCHAR(100) NULL,
  price DECIMAL(10, 2) NOT NULL DEFAULT 0,
  mileage INT NULL,
  description TEXT NULL,
  verification_status VARCHAR(20) NOT NULL DEFAULT 'UNVERIFIED',
  confidence_score INT NOT NULL DEFAULT 100,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uix_batch_vin (batch_id, vin),
  KEY idx_versions_dealer_vin (dealership_id, vin),
  CONSTRAINT fk_versions_batch FOREIGN KEY (batch_id) REFERENCES ingestion_batches(id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS quarantined_rows (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  batch_id VARCHAR(64) NOT NULL,
  vin VARCHAR(17) NULL,
  stock_number VARCHAR(50) NULL,
  vehicle VARCHAR(255) NULL,
  uploaded_price DECIMAL(10, 2) NULL,
  active_price DECIMAL(10, 2) NULL,
  source_name VARCHAR(255) NULL,
  sanitized_payload JSON NOT NULL,
  rejection_codes JSON NOT NULL,
  detail_text VARCHAR(500) NULL,
  reviewed TINYINT(1) NOT NULL DEFAULT 0,
  override_applied TINYINT(1) NOT NULL DEFAULT 0,
  reviewed_by VARCHAR(100) NULL,
  reviewed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_quarantine_review (dealership_id, reviewed),
  CONSTRAINT fk_quarantine_batch FOREIGN KEY (batch_id) REFERENCES ingestion_batches(id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS lead_locks (
  dealership_id VARCHAR(64) NOT NULL,
  vin VARCHAR(17) NOT NULL,
  lead_id VARCHAR(64) NOT NULL,
  customer_name VARCHAR(191) NULL,
  stock_number VARCHAR(50) NULL,
  vehicle VARCHAR(255) NULL,
  idempotency_key CHAR(36) NOT NULL,
  locked_until DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (dealership_id, vin),
  UNIQUE KEY uix_lock_idempotency (idempotency_key),
  KEY idx_locks_lead (dealership_id, lead_id, locked_until)
);

CREATE TABLE IF NOT EXISTS ai_action_audit_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  dealership_id VARCHAR(64) NOT NULL,
  action VARCHAR(50) NOT NULL,
  vin VARCHAR(17) NULL,
  lead_id VARCHAR(64) NULL,
  authorized TINYINT(1) NOT NULL DEFAULT 0,
  reason_code VARCHAR(100) NOT NULL,
  correlation_id VARCHAR(64) NOT NULL,
  actor VARCHAR(100) NULL,
  metadata JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_audit_dealer_time (dealership_id, created_at)
);

CREATE TABLE IF NOT EXISTS security_control (
  control_name VARCHAR(100) PRIMARY KEY,
  enabled TINYINT(1) NOT NULL,
  updated_by VARCHAR(100) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

INSERT INTO security_control (control_name, enabled, updated_by)
VALUES ('AI_AUTOMATION_PAUSED', 1, 'INITIAL_SECURITY_DEFAULT')
ON DUPLICATE KEY UPDATE control_name = control_name;

CREATE TABLE IF NOT EXISTS dealer_rate_limits (
  dealership_id VARCHAR(64) NOT NULL,
  bucket_key VARCHAR(64) NOT NULL,
  window_started_at DATETIME NOT NULL,
  hit_count INT NOT NULL DEFAULT 0,
  PRIMARY KEY (dealership_id, bucket_key)
);
