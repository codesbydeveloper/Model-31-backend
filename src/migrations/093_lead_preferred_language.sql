-- Step 3: Shared language memory (en / es) across SMS, email, and Voice
ALTER TABLE leads
  ADD COLUMN preferred_language VARCHAR(8) NOT NULL DEFAULT 'en';
