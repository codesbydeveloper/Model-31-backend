-- STEP 2 / Eyes: Daily Inventory Rescue — 14-day per-buyer cooldown (MySQL, not Redis).

CREATE TABLE IF NOT EXISTS eyes_rescue_cooldowns (
  dealership_id VARCHAR(64) NOT NULL,
  phone_number VARCHAR(32) NOT NULL,
  lead_id VARCHAR(64) NULL,
  vin VARCHAR(32) NULL,
  stock_number VARCHAR(64) NULL,
  rescue_reason VARCHAR(32) NULL,
  message_preview VARCHAR(255) NULL,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (dealership_id, phone_number),
  KEY idx_eyes_sent_at (sent_at),
  KEY idx_eyes_lead (lead_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
