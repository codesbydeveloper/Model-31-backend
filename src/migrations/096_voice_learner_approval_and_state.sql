-- Step 96: Super Admin approval gate on golden_conversation_examples
-- + MySQL-backed last_run_at state for the 31-day voice learner (no Redis required).

ALTER TABLE golden_conversation_examples
  ADD COLUMN approved TINYINT(1) NOT NULL DEFAULT 0 AFTER verified_sold;

CREATE TABLE IF NOT EXISTS voice_learner_state (
  state_key VARCHAR(64) PRIMARY KEY,
  state_value VARCHAR(255) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
