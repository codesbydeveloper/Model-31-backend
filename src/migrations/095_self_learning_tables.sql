-- Step 7: Self-learning tables for Voice, SMS, and Email
-- Uses VARCHAR(64) dealership_id / lead_id to match Model 31 text IDs (dlr_..., lead_...).

CREATE TABLE IF NOT EXISTS golden_conversation_examples (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  dealership_id VARCHAR(64) NOT NULL,
  lead_id VARCHAR(64) NULL,
  channel ENUM('voice', 'sms', 'email') NOT NULL DEFAULT 'voice',
  intent_tag VARCHAR(50) NOT NULL DEFAULT 'general',
  snippet_text TEXT NOT NULL,
  quality_score INT NOT NULL DEFAULT 9,
  verified_sold TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_golden_dealer_channel (dealership_id, channel, verified_sold, quality_score),
  INDEX idx_golden_dealer_lead (dealership_id, lead_id)
);

CREATE TABLE IF NOT EXISTS flagged_call_reviews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  dealership_id VARCHAR(64) NOT NULL,
  lead_id VARCHAR(64) NULL,
  channel ENUM('voice', 'sms', 'email') NOT NULL DEFAULT 'voice',
  failure_reason VARCHAR(120) NOT NULL,
  transcript_snippet TEXT NOT NULL,
  reviewed TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_flagged_dealer (dealership_id, reviewed, created_at)
);
