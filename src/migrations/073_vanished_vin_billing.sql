-- Vanished VIN auto-billing (client Part 2)
-- Rules: VARCHAR dealership_id, utf8mb4_0900_ai_ci, no FKs (live MySQL safety).
-- Ledger is append-only in app code (void = new row, never UPDATE/DELETE charge rows).

CREATE TABLE IF NOT EXISTS vanished_inventory_queue (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  vin VARCHAR(32) NOT NULL,
  stock_number VARCHAR(50) NULL,
  year INT NULL,
  make VARCHAR(100) NULL,
  model VARCHAR(100) NULL,
  trim_text VARCHAR(100) NULL,
  price DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
  vehicle_title VARCHAR(191) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'pending_sale_check',
  vanished_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_vanished_dealer_vin (dealership_id, vin),
  KEY idx_vanished_status_time (status, vanished_at),
  KEY idx_vanished_dealer (dealership_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Append-only $31 billing ledger (hash-chained). Do not UPDATE/DELETE charge rows in code.
CREATE TABLE IF NOT EXISTS model31_billing_ledger (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  lead_id VARCHAR(64) NULL,
  vin VARCHAR(32) NOT NULL,
  fee_usd DECIMAL(10, 2) NOT NULL DEFAULT 31.00,
  attribution_source VARCHAR(64) NOT NULL,
  match_type VARCHAR(20) NOT NULL DEFAULT 'vin',
  proof_json JSON NOT NULL,
  previous_hash VARCHAR(64) NOT NULL,
  sha256_fingerprint VARCHAR(64) NOT NULL,
  payment_status VARCHAR(32) NOT NULL DEFAULT 'pending_review',
  stripe_invoice_id VARCHAR(128) NULL,
  entry_type VARCHAR(20) NOT NULL DEFAULT 'CHARGE',
  voids_ledger_id VARCHAR(64) NULL,
  billed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  paid_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ledger_dealer_vin (dealership_id, vin),
  KEY idx_ledger_dealer_lead (dealership_id, lead_id),
  KEY idx_ledger_payment (payment_status),
  KEY idx_ledger_source (attribution_source),
  KEY idx_ledger_fingerprint (sha256_fingerprint)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
