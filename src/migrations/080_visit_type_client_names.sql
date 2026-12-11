-- STEP 1: align visit_type values with client names.
-- HERE → sms_here_checkin ; 36h "I bought…" → post_visit_sms_confirmed

UPDATE verified_showroom_visits
SET visit_type = 'sms_here_checkin'
WHERE visit_type IN ('HERE_ARRIVAL', 'HERE');

UPDATE verified_showroom_visits
SET visit_type = 'post_visit_sms_confirmed'
WHERE visit_type IN ('POST_VISIT_SMS_CONFIRMED');
