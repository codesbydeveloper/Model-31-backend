-- STEP 8: Human-AI Collision Guard (48h) — MySQL, not Redis
-- Collation utf8mb4_0900_ai_ci

CREATE TABLE IF NOT EXISTS human_takeovers (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  buyer_phone VARCHAR(30) NOT NULL,
  lead_id VARCHAR(64) NULL,
  reason VARCHAR(80) NOT NULL DEFAULT 'manual_claim',
  vehicle_name VARCHAR(191) NULL,
  paused_at DATETIME NOT NULL,
  resume_at DATETIME NOT NULL,
  rescued_at DATETIME NULL,
  cleared_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ht_dealer_phone (dealership_id, buyer_phone),
  KEY ht_resume (resume_at),
  KEY ht_lead (lead_id),
  KEY ht_active (dealership_id, cleared_at, resume_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE dealerships
  ADD COLUMN email_domain VARCHAR(191) NULL AFTER inbound_email;
