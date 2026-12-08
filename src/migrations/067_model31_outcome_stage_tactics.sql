-- STEP 3: save conversation stage + active tactics on outcome/turn logs
ALTER TABLE model31_outcome_log
  ADD COLUMN stage VARCHAR(40) NULL AFTER buyer_path,
  ADD COLUMN active_tactics JSON NULL AFTER stage;
