-- STEP 7: AI-buyer soft redirect (3-turn) — MySQL state (no Redis).

CREATE TABLE IF NOT EXISTS ai_buyer_redirects (
  id VARCHAR(40) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  lead_id VARCHAR(64) NULL,
  buyer_phone VARCHAR(32) NOT NULL,
  vin VARCHAR(32) NULL,
  stock_number VARCHAR(64) NULL,
  vehicle_label VARCHAR(191) NULL,
  condition_label VARCHAR(64) NULL,
  floor_otd DECIMAL(12, 2) NOT NULL,
  offered_price DECIMAL(12, 2) NULL,
  stage TINYINT NOT NULL DEFAULT 1,
  turn1_script TINYINT NULL,
  expires_at DATETIME NULL,
  call_alerted_at DATETIME NULL,
  closed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ai_redirect_active (dealership_id, buyer_phone, closed_at, updated_at),
  KEY idx_ai_redirect_lead (lead_id, closed_at),
  KEY idx_ai_redirect_script (dealership_id, turn1_script, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
