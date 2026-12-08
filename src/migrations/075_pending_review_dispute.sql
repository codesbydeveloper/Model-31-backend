-- STEP 6: dealer Dispute on pending_review → Super Admin sees "Disputed"
-- pending_since drives "Auto-approves on [date]" (pending + 7 days)

ALTER TABLE vanished_inventory_queue
  ADD COLUMN disputed TINYINT(1) NOT NULL DEFAULT 0 AFTER status,
  ADD COLUMN disputed_at DATETIME NULL AFTER disputed,
  ADD COLUMN disputed_by VARCHAR(128) NULL AFTER disputed_at,
  ADD COLUMN dispute_reason VARCHAR(255) NULL AFTER disputed_by,
  ADD COLUMN pending_since DATETIME NULL AFTER dispute_reason;

UPDATE vanished_inventory_queue
SET pending_since = COALESCE(updated_at, vanished_at, NOW())
WHERE status = 'pending_review'
  AND pending_since IS NULL;
