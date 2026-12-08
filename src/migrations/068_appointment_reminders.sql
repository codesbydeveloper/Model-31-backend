-- STEP 6: appointment reminders (24h / 2h) + no-show recovery
ALTER TABLE appointments
  ADD COLUMN appointment_starts_at DATETIME NULL AFTER appointment_time,
  ADD COLUMN reminder_24h_sent_at DATETIME NULL AFTER notes,
  ADD COLUMN reminder_2h_sent_at DATETIME NULL AFTER reminder_24h_sent_at,
  ADD COLUMN noshow_sent_at DATETIME NULL AFTER reminder_2h_sent_at,
  ADD COLUMN here_at DATETIME NULL AFTER noshow_sent_at;

CREATE INDEX appointments_starts_at ON appointments (appointment_starts_at);
CREATE INDEX appointments_status_starts ON appointments (status, appointment_starts_at);
