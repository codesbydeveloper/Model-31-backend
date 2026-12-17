const pool = require("../config/database");
const { decryptToken } = require("../utils/tokenCrypto");
const { partsInZone } = require("../utils/dealerClock");
const { sendSms } = require("./smsCarrierService");
const { sendTextEmail } = require("./postmarkService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");
const { withFirstSmsIntro, markFirstSmsSent } = require("./firstSmsService");
const { isAiPaused } = require("./aiAuthorizationService");

function messageFor(row) {
  const who = row.customer_name ? `Hi ${row.customer_name}, ` : "";
  const car = row.vehicle ? ` your ${row.vehicle}` : " your vehicle";
  return `${who}${row.dealer_name} here.${car} is due for service. Reply to book a visit.`.replace(/\s+/g, " ").trim();
}

async function sendOne(row) {
  const text = messageFor(row);
  const full =
    row.plan_type === "full" &&
    String(row.sms_status || "").toUpperCase() === "CONNECTED" &&
    row.sms_phone_number &&
    row.sms_auth_token &&
    row.phone;
  if (full) {
    const guard = await tcpaConsentGuard({
      dealershipId: row.dealership_id,
      phone: row.phone,
      path: "service_outreach_sms",
    });
    if (guard.allowed) {
      // B8: first SMS to this number gets the legal-name + opt-out intro.
      const intro = await withFirstSmsIntro({
        dealershipId: row.dealership_id,
        phone: row.phone,
        body: text,
      });
      const authToken = decryptToken(row.sms_auth_token);
      await sendSms(
        {
          providerType: row.sms_provider,
          accountSid: row.sms_account_sid,
          authToken,
          phoneNumber: row.sms_phone_number,
          carrierProfileId: row.sms_profile_id || null,
        },
        { to: row.phone, body: intro.body }
      );
      if (intro.first) await markFirstSmsSent(row.dealership_id, row.phone);
      return;
    }
    if (!row.email) {
      throw new Error(`TCPA_${guard.action}:${guard.reason}`);
    }
  }
  if (row.email) {
    const sent = await sendTextEmail({
      to: row.email,
      subject: `${row.dealer_name} service reminder`,
      text,
    });
    if (!sent.sent) throw new Error("Service email was not sent");
    return;
  }
  throw new Error("No phone for texting and no email");
}

async function processServiceOutreach() {
  if (await isAiPaused()) return;
  const [rows] = await pool.query(
    `SELECT s.id, s.dealership_id, s.customer_name, s.phone, s.email, s.vehicle,
            d.id AS dealer_id, d.name AS dealer_name, d.plan_type, d.timezone, d.sms_status, d.sms_provider,
            d.sms_account_sid, d.sms_auth_token, d.sms_phone_number, d.sms_profile_id
     FROM email_service_contacts s
     JOIN dealerships d ON d.id = s.dealership_id
     WHERE s.outreach_status = 'pending'
     ORDER BY s.created_at ASC
     LIMIT 50`
  );
  for (const row of rows) {
    if (partsInZone(new Date(), row.timezone || "America/New_York").hour !== 8) continue;
    const [locked] = await pool.query(
      `UPDATE email_service_contacts SET outreach_status = 'sending' WHERE id = ? AND outreach_status = 'pending'`,
      [row.id]
    );
    if (!locked.affectedRows) continue;
    try {
      await sendOne(row);
      await pool.query(`UPDATE email_service_contacts SET outreach_status = 'sent' WHERE id = ?`, [row.id]);
    } catch (err) {
      console.error("[EMAIL] Service outreach failed:", err.message);
      const errorText = String(err.message || "");
      const status = errorText.startsWith("TCPA_HOLD:")
        ? "pending"
        : errorText.startsWith("TCPA_") || errorText.includes("No phone")
          ? "skipped"
          : "failed";
      await pool.query(`UPDATE email_service_contacts SET outreach_status = ? WHERE id = ?`, [status, row.id]);
    }
  }
}

module.exports = { processServiceOutreach };
