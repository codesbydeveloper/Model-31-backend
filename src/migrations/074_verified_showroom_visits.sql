-- STEP 1: verified showroom visits (HERE / appointment / CLAIM + check-in)
-- dealership_id VARCHAR, collation utf8mb4_0900_ai_ci. No FKs (live MySQL safety).

CREATE TABLE IF NOT EXISTS verified_showroom_visits (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  customer_phone VARCHAR(30) NOT NULL,
  visit_type VARCHAR(32) NOT NULL,
  vehicle_discussed VARCHAR(191) NULL,
  checkin_sent TINYINT(1) NOT NULL DEFAULT 0,
  buyer_confirmed_purchase TINYINT(1) NOT NULL DEFAULT 0,
  visited_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_visits_dealer_phone (dealership_id, customer_phone, visited_at),
  KEY idx_visits_type (visit_type),
  KEY idx_visits_checkin (checkin_sent, visited_at),
  KEY idx_visits_confirmed (buyer_confirmed_purchase)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
