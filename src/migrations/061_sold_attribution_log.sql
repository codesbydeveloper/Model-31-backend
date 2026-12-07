-- Step 1: Verified Sold Cars ($31 Attribution Log)
-- One car (VIN) per dealership = one row forever (never double-billed).
-- Sources later: Mark Sold, Sold CSV, Nightly Email CSV, Manager SMS SOLD.

CREATE TABLE IF NOT EXISTS sold_attribution_log (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  vin VARCHAR(32) NOT NULL,
  vehicle_title VARCHAR(191) NOT NULL DEFAULT '',
  buyer_name VARCHAR(191) NOT NULL DEFAULT '',
  buyer_phone VARCHAR(30) NOT NULL DEFAULT '',
  attribution_source VARCHAR(40) NOT NULL DEFAULT 'MARK_SOLD',
  fee_usd DECIMAL(10, 2) NOT NULL DEFAULT 31.00,
  sold_at DATETIME NOT NULL,
  lead_id VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY sold_attribution_dealer_vin (dealership_id, vin),
  KEY sold_attribution_dealer (dealership_id),
  KEY sold_attribution_sold_at (sold_at),
  KEY sold_attribution_lead (lead_id),
  CONSTRAINT sold_attribution_dealer_fk
    FOREIGN KEY (dealership_id) REFERENCES dealerships(id)
    ON DELETE CASCADE,
  CONSTRAINT sold_attribution_lead_fk
    FOREIGN KEY (lead_id) REFERENCES leads(id)
    ON DELETE SET NULL
);
