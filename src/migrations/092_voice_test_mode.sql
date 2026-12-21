-- Step 6: Voice test mode (transfers off, or routed to a test phone number)
ALTER TABLE dealerships
  ADD COLUMN voice_test_mode TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN voice_test_transfer_phone VARCHAR(32) NULL;
