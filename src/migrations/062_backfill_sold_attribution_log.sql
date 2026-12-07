-- Step 3: copy existing model31_charges into sold_attribution_log (idempotent).
-- UNIQUE (dealership_id, vin) → already-copied cars are skipped.

INSERT IGNORE INTO sold_attribution_log
  (id, dealership_id, vin, vehicle_title, buyer_name, buyer_phone,
   attribution_source, fee_usd, sold_at, lead_id, created_at)
SELECT
  CONCAT('sal_bf_', LOWER(SUBSTRING(MD5(CONCAT(c.dealership_id, '|', UPPER(TRIM(c.vin)))), 1, 16))),
  c.dealership_id,
  UPPER(TRIM(c.vin)),
  COALESCE(NULLIF(TRIM(l.vehicle), ''), ''),
  COALESCE(c.buyer_name, ''),
  COALESCE(c.buyer_phone, ''),
  CASE
    WHEN UPPER(COALESCE(c.source, '')) = 'MARK_SOLD' THEN 'MARK_SOLD'
    WHEN UPPER(COALESCE(c.source, '')) IN ('SOLD_FILE', 'SOLD_CSV') THEN 'SOLD_FILE'
    ELSE UPPER(COALESCE(NULLIF(TRIM(c.source), ''), 'SOLD_FILE'))
  END,
  COALESCE(c.amount, 31.00),
  COALESCE(c.sold_date, DATE(c.created_at), CURRENT_DATE),
  c.lead_id,
  COALESCE(c.created_at, NOW())
FROM model31_charges c
LEFT JOIN leads l ON l.id = c.lead_id
WHERE c.vin IS NOT NULL
  AND TRIM(c.vin) <> '';
