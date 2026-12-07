-- Step 9: OEM / Brand Legal Disclaimer (Settings text box)
ALTER TABLE dealership_settings
  ADD COLUMN oem_legal_disclaimer TEXT NULL AFTER after_hours_routing;
