-- Step 11: optional OEM MAP price on inventory CSV / vehicles
ALTER TABLE merchandising_vehicles
  ADD COLUMN oem_map_price DECIMAL(12, 2) NULL AFTER min_price;
