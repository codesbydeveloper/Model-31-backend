-- STEP 7: Service → sales trade-in offer tracking
ALTER TABLE leads
  ADD COLUMN service_sales_status VARCHAR(30) NULL AFTER notes,
  ADD COLUMN service_sales_offered_at DATETIME NULL AFTER service_sales_status,
  ADD COLUMN service_sales_alerted_at DATETIME NULL AFTER service_sales_offered_at;

CREATE INDEX leads_service_sales_status ON leads (dealership_id, service_sales_status);
