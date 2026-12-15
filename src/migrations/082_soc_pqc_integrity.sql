-- B1: SOC 2 Type II + Post-Quantum integrity columns
-- Adapted for Model 31: VARCHAR dealership_id, utf8mb4_0900_ai_ci
-- Does NOT use client sample dealer_id INT / model31_app.

-- 1. Billing ledger: post-quantum signature + key version
ALTER TABLE model31_billing_ledger
  ADD COLUMN pqc_signature TEXT NULL
    AFTER sha256_fingerprint;

ALTER TABLE model31_billing_ledger
  ADD COLUMN pqc_key_version VARCHAR(16) NOT NULL DEFAULT 'v1'
    AFTER pqc_signature;

-- 2. Audit log: per-dealer hash chain + PQC (keep existing dealership_id / actor / metadata)
ALTER TABLE ai_action_audit_log
  ADD COLUMN actor_id VARCHAR(100) NULL
    AFTER actor;

ALTER TABLE ai_action_audit_log
  ADD COLUMN model_version VARCHAR(32) NULL DEFAULT '31.3.0'
    AFTER actor_id;

ALTER TABLE ai_action_audit_log
  ADD COLUMN params_hash VARCHAR(64) NOT NULL DEFAULT 'production-v1'
    AFTER model_version;

ALTER TABLE ai_action_audit_log
  ADD COLUMN input_json JSON NULL
    AFTER params_hash;

ALTER TABLE ai_action_audit_log
  ADD COLUMN output_json JSON NULL
    AFTER input_json;

ALTER TABLE ai_action_audit_log
  ADD COLUMN prev_hash VARCHAR(64) NULL
    AFTER output_json;

ALTER TABLE ai_action_audit_log
  ADD COLUMN entry_hash VARCHAR(64) NULL
    AFTER prev_hash;

ALTER TABLE ai_action_audit_log
  ADD COLUMN pqc_signature TEXT NULL
    AFTER entry_hash;

ALTER TABLE ai_action_audit_log
  ADD COLUMN pqc_key_version VARCHAR(16) NOT NULL DEFAULT 'v1'
    AFTER pqc_signature;

ALTER TABLE ai_action_audit_log
  ADD INDEX idx_audit_dealer_id (dealership_id, id);

-- 3. Screen 4 review queue (toxicity / angry-buyer flags — non-blocking)
CREATE TABLE IF NOT EXISTS screen4_review_flags (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  dealership_id VARCHAR(64) NOT NULL,
  lead_id VARCHAR(64) NULL,
  channel VARCHAR(32) NOT NULL DEFAULT 'sms',
  message_text TEXT NULL,
  toxicity_score DECIMAL(6, 4) NULL,
  reason_code VARCHAR(100) NULL,
  author_id VARCHAR(100) NULL,
  scores_json JSON NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'open',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_s4_dealer_time (dealership_id, created_at),
  KEY idx_s4_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
