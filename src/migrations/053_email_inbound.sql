-- Service-list rows from an inbound CSV, and a log so the same email is not read twice.

CREATE TABLE IF NOT EXISTS email_service_contacts (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NOT NULL,
  customer_name VARCHAR(191) NULL,
  phone VARCHAR(30) NULL,
  email VARCHAR(191) NULL,
  vehicle VARCHAR(255) NULL,
  mileage INT NULL,
  service_date DATE NULL,
  outreach_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY email_service_dealer (dealership_id, outreach_status),
  CONSTRAINT email_service_dealership_fk
    FOREIGN KEY (dealership_id) REFERENCES dealerships(id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS email_inbound_log (
  id VARCHAR(64) NOT NULL,
  dealership_id VARCHAR(64) NULL,
  message_id VARCHAR(191) NULL,
  kind VARCHAR(40) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY email_inbound_message (message_id)
);
