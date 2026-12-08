-- STEP 10: 31-day self-learning tallies (signals + wins → ADVOCATE weight calibration)
-- Collation utf8mb4_0900_ai_ci. No FKs (live MySQL safety).

CREATE TABLE IF NOT EXISTS model31_tally_stats (
  dealership_id VARCHAR(64) NOT NULL,
  signal_name VARCHAR(32) NOT NULL,
  lead_count INT NOT NULL DEFAULT 0,
  win_count INT NOT NULL DEFAULT 0,
  current_weight DECIMAL(5,2) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (dealership_id, signal_name),
  KEY m31_tally_dealer (dealership_id),
  KEY m31_tally_signal (signal_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Once-per-lead signal sighting so lead_count / win_count do not inflate
CREATE TABLE IF NOT EXISTS model31_tally_lead_signals (
  dealership_id VARCHAR(64) NOT NULL,
  lead_id VARCHAR(64) NOT NULL,
  signal_name VARCHAR(32) NOT NULL,
  is_win TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (dealership_id, lead_id, signal_name),
  KEY m31_tally_lead (lead_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Last 31-day calibration run marker (single-row job state)
CREATE TABLE IF NOT EXISTS model31_tally_meta (
  id TINYINT NOT NULL DEFAULT 1,
  last_calibration_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT IGNORE INTO model31_tally_meta (id, last_calibration_at) VALUES (1, NULL);
