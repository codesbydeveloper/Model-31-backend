const pool = require("../config/database");
const { normalizePhone } = require("../utils/smsPhone");

// B8: the FIRST SMS to each number must identify the business by its legal
// name and carry opt-out instructions. The backend adds
//   "<legal_name>: <message> Reply STOP to opt out"
// automatically — it is hard-coded here, not a setting anyone can edit.
// "First" is tracked per (dealership, phone) in sms_first_contact, and the
// row is only written AFTER a send actually succeeds, so a failed send does
// not burn the first-message intro.

function cleanPhone(phone) {
  return normalizePhone(phone || "") || String(phone || "").trim();
}

async function dealerLegalName(dealershipId) {
  try {
    const [rows] = await pool.query(
      `SELECT legal_name, name FROM dealerships WHERE id = ? LIMIT 1`,
      [dealershipId]
    );
    const row = rows[0] || {};
    return String(row.legal_name || row.name || "").trim();
  } catch (err) {
    console.error("[TCPA] Could not load dealer legal name:", err.message);
    return "";
  }
}

async function isFirstSmsToNumber(dealershipId, phone) {
  const clean = cleanPhone(phone);
  if (!dealershipId || !clean) return false;
  try {
    const [rows] = await pool.query(
      `SELECT 1 AS seen FROM sms_first_contact WHERE dealership_id = ? AND phone = ? LIMIT 1`,
      [dealershipId, clean]
    );
    return !rows[0];
  } catch (err) {
    // Fail safe: when in doubt, add the intro rather than skip it.
    console.error("[TCPA] First-contact check failed:", err.message);
    return true;
  }
}

async function markFirstSmsSent(dealershipId, phone) {
  const clean = cleanPhone(phone);
  if (!dealershipId || !clean) return;
  try {
    await pool.query(
      `INSERT IGNORE INTO sms_first_contact (dealership_id, phone) VALUES (?, ?)`,
      [dealershipId, clean]
    );
  } catch (err) {
    console.error("[TCPA] Could not record first SMS:", err.message);
  }
}

/**
 * Returns { body, first }. If this is the first SMS to the number, body is
 * rewritten to "<legal_name>: <body> Reply STOP to opt out". The exact
 * opt-out phrase is always present on a first message, even if the body
 * already ends with a shorter "Reply STOP" line.
 * The caller must call markFirstSmsSent() after the send succeeds.
 */
async function withFirstSmsIntro({ dealershipId, phone, body } = {}) {
  const text = String(body || "").trim();
  if (!text) return { body: text, first: false };
  const first = await isFirstSmsToNumber(dealershipId, phone);
  if (!first) return { body: text, first: false };

  const legalName = await dealerLegalName(dealershipId);
  let out = text;
  if (legalName && !out.toLowerCase().startsWith(legalName.toLowerCase())) {
    out = `${legalName}: ${out}`;
  }
  if (!/reply stop to opt out/i.test(out)) {
    out = `${out} Reply STOP to opt out`;
  }
  return { body: out, first: true };
}

module.exports = {
  isFirstSmsToNumber,
  markFirstSmsSent,
  withFirstSmsIntro,
};
