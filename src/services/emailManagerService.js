const pool = require("../config/database");
const { sendTextEmail } = require("./postmarkService");

function noticeKind(mail, extracted) {
  const blob = `${mail?.subject || ""} ${mail?.text || ""}`.toLowerCase();
  const dealSheet = Boolean(extracted?.dealSheet || extracted?.deal_sheet);
  const appointment = String(extracted?.appointment || "").trim();
  if (dealSheet || blob.includes("deal sheet")) return "deal_sheet";
  if (appointment || blob.includes("appointment") || blob.includes("test drive")) return "appointment";
  return "lead";
}

function noticeTitle(kind) {
  if (kind === "deal_sheet") return "Deal sheet";
  if (kind === "appointment") return "Appointment";
  return "New lead";
}

async function emailManager(dealer, kind, fields) {
  const to = String(dealer?.sms_manager_email || "").trim();
  if (!to) {
    console.log("[EMAIL] Manager email is missing; skip manager notice.");
    return { sent: false, skipped: true };
  }
  const title = noticeTitle(kind);
  const when = String(fields.appointment || "").trim();
  const lines = [
    title,
    `Name: ${fields.name || "not captured"}`,
    `Phone: ${fields.phone || "not captured"}`,
    `Email: ${fields.email || "not captured"}`,
    `Vehicle: ${fields.vehicle || "not captured"}`,
    when ? `When: ${when}` : "",
    fields.source ? `Source: ${fields.source}` : "",
  ].filter(Boolean);
  return sendTextEmail({
    to,
    subject: `${title}: ${fields.name || dealer.name || "Model 31"}`.slice(0, 200),
    text: lines.join("\n"),
  });
}

async function runFortyEightHourReminders() {
  const [rows] = await pool.query(
    `SELECT d.id, d.name, d.sms_manager_email, d.inbound_email
     FROM dealerships d
     WHERE d.plan_type = 'email_only'
       AND d.email_ai_enabled = 1
       AND d.signup_at IS NOT NULL
       AND d.signup_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 48 HOUR)
       AND d.email_reminder_sent_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.dealership_id = d.id)
     LIMIT 50`
  );
  for (const row of rows) {
    const address = row.inbound_email || "your Model 31 address";
    const sent = await sendTextEmail({
      to: row.sms_manager_email,
      subject: "Paste your Model 31 address",
      text: [
        "No leads have arrived yet.",
        "",
        "Paste your Model 31 address on CarGurus and Craigslist:",
        address,
      ].join("\n"),
    });
    if (sent.sent) {
      await pool.query(
        `UPDATE dealerships SET email_reminder_sent_at = UTC_TIMESTAMP() WHERE id = ? AND email_reminder_sent_at IS NULL`,
        [row.id]
      );
    }
  }
}

module.exports = { noticeKind, emailManager, runFortyEightHourReminders };
