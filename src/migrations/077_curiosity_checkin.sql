-- STEP 4: 36-hour curiosity check-in — once per lead (no visit, silent 36h).

ALTER TABLE leads
  ADD COLUMN curiosity_checkin_sent_at DATETIME NULL
    AFTER updated_at;

ALTER TABLE leads
  ADD KEY idx_leads_curiosity_checkin (curiosity_checkin_sent_at);
