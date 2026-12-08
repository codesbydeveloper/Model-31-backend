-- STEP 2: Brain outcome feedback (sold / appointment / buyer path)
-- Collation utf8mb4_0900_ai_ci. No FKs (live MySQL safety).

CREATE TABLE IF NOT EXISTS model31_outcome_log (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  lead_id VARCHAR(64) NULL,
  buyer_path VARCHAR(20) NOT NULL DEFAULT 'REGULAR',
  sold TINYINT(1) NOT NULL DEFAULT 0,
  appointment_booked TINYINT(1) NOT NULL DEFAULT 0,
  appointment_kept TINYINT(1) NOT NULL DEFAULT 0,
  notes VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY m31_outcome_dealer (dealership_id),
  KEY m31_outcome_lead (lead_id),
  KEY m31_outcome_path (buyer_path),
  KEY m31_outcome_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
