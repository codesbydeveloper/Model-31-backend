-- First-SMS tracking: one row per (dealership, phone) once the first text
-- has actually been delivered, so the backend can add the legal-name intro
-- ("<legal_name>: ... Reply STOP to opt out") to the first SMS only.

CREATE TABLE IF NOT EXISTS sms_first_contact (
  dealership_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
  phone VARCHAR(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
  first_sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (dealership_id, phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
