-- STEP 8: attribution_tier on billing ledger (for proof + Verified Sold).
-- Safe on live MySQL: ADD COLUMN IF NOT EXISTS pattern via information_schema check
-- is not portable here; use plain ADD and ignore duplicate-column on re-run in app migrate.

ALTER TABLE model31_billing_ledger
  ADD COLUMN attribution_tier VARCHAR(64) NULL
    AFTER match_type;

ALTER TABLE model31_billing_ledger
  ADD KEY idx_ledger_attribution_tier (attribution_tier);
