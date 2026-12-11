-- STEP 6: optional Senior Closer cell (alerts fall back to manager / sales alert phones).

ALTER TABLE dealerships
  ADD COLUMN senior_closer_mobile VARCHAR(30) NULL
    AFTER sms_manager_mobile;
