-- STEP 9: SHA-256 fingerprint on $31 sold attribution ledger
ALTER TABLE sold_attribution_log
  ADD COLUMN sha256_fingerprint CHAR(64) NULL AFTER fee_usd;

CREATE INDEX sold_attribution_fingerprint ON sold_attribution_log (sha256_fingerprint);
