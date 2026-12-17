-- Email AI stays on by default. Model 31 inboxes answer mail unless a dealer turns the switch off.
ALTER TABLE dealerships
  MODIFY COLUMN email_ai_enabled TINYINT(1) NOT NULL DEFAULT 1;

UPDATE dealerships
SET email_ai_enabled = 1
WHERE email_ai_enabled = 0;
