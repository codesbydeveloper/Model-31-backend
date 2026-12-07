-- Step 12/13: buyer badge tier (REGULAR default; manager can set ADVOCATE)
-- Separate from leads.tier (Tier A/B/C score band).
ALTER TABLE leads
  ADD COLUMN buyer_tier VARCHAR(20) NOT NULL DEFAULT 'REGULAR' AFTER tier;
