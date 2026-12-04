const pool = require("../config/database");
const { decryptToken } = require("../utils/tokenCrypto");
const { normalizePhone, formatDisplayPhone } = require("../utils/smsPhone");
const { sendSms } = require("./smsCarrierService");
const { parseAlertPhones } = require("./smsSoldCommandService");

// Job 3 Step 5:
// Rep lead (new assign+lock) → alert that salesperson
// Pool lead → alert the manager
// Locked follow-up texts do NOT re-alert (no spam).

function clip(text, max = 80) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  if (!value) return "";
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

async function loadDealerSmsAccount(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, sms_provider, sms_account_sid, sms_auth_token, sms_phone_number,
            sms_profile_id, sms_status, sms_manager_mobile, sales_alert_phones
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  const row = rows[0];
  if (!row) return null;
  if (
    String(row.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED" ||
    !row.sms_provider ||
    !row.sms_phone_number ||
    !row.sms_auth_token
  ) {
    return null;
  }
  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch (err) {
    console.error(`[BILLBOARD] Alert token decrypt failed for ${dealershipId}:`, err.message);
    return null;
  }
  if (!authToken) return null;
  return {
    dealershipId: row.id,
    dealershipName: row.name || "Dealership",
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid,
    authToken,
    phoneNumber: row.sms_phone_number,
    carrierProfileId: row.sms_profile_id || null,
    managerMobile: normalizePhone(row.sms_manager_mobile) || "",
    alertPhones: parseAlertPhones(row.sales_alert_phones, row.sms_manager_mobile),
  };
}

async function loadLeadSummary(leadId) {
  if (!leadId) return null;
  const [rows] = await pool.query(
    `SELECT id, customer_name, customer_phone, vehicle, source_code
     FROM leads WHERE id = ? LIMIT 1`,
    [leadId]
  );
  return rows[0] || null;
}

async function loadSalespersonPhone(salespersonId) {
  if (!salespersonId) return null;
  const [rows] = await pool.query(
    `SELECT id, name, phone, rep_code FROM users WHERE id = ? LIMIT 1`,
    [salespersonId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || "",
    repCode: row.rep_code || "",
    phone: normalizePhone(row.phone) || "",
  };
}

async function sendAlertSms(account, to, body) {
  if (!account || !to || !body) return { sent: false, reason: "missing" };
  try {
    await sendSms(account, { to, body });
    return { sent: true, to };
  } catch (err) {
    console.error(`[BILLBOARD] Alert SMS to ${to} failed:`, err.message);
    return { sent: false, to, reason: err.message };
  }
}

/**
 * Send staff alert for a new Billboard routing result.
 * Only fires on route "assigned" or "pool".
 */
async function sendBillboardLeadAlert({
  dealershipId,
  leadId,
  phone,
  text,
  routing,
} = {}) {
  if (!routing || !["assigned", "pool"].includes(routing.route)) {
    return { sent: false, skipped: true, reason: "not_new_route" };
  }

  const account = await loadDealerSmsAccount(dealershipId);
  if (!account) {
    return { sent: false, reason: "sms_account_unavailable" };
  }

  const lead = await loadLeadSummary(leadId);
  const buyerPhone = formatDisplayPhone(phone || lead?.customer_phone || "") || phone || "";
  const buyerName = String(lead?.customer_name || "").trim();
  const who = buyerName && buyerName !== buyerPhone ? `${buyerName} (${buyerPhone})` : buyerPhone;
  const snippet = clip(text);
  const vehicle = String(lead?.vehicle || "").trim();

  if (routing.route === "assigned") {
    const rep = await loadSalespersonPhone(routing.salespersonId);
    if (!rep?.phone) {
      console.log(
        `[BILLBOARD] Rep alert skipped — no phone on salesperson ${routing.salespersonId || ""}.`
      );
      return { sent: false, reason: "rep_phone_missing", route: "assigned" };
    }
    const body =
      `New Billboard lead (${routing.repCode || rep.repCode || "REP"}): ${who}` +
      (vehicle ? ` · ${vehicle}` : "") +
      (snippet ? ` — "${snippet}"` : "") +
      `. Open Conversations to reply.`;
    const result = await sendAlertSms(account, rep.phone, body);
    if (result.sent) {
      console.log(`[BILLBOARD] Rep alert sent to ${rep.name || rep.phone} (${rep.phone}).`);
    }
    return { ...result, route: "assigned", target: "salesperson" };
  }

  // Pool → manager / sales alert phones
  const targets = [...new Set((account.alertPhones || []).filter(Boolean))];
  if (account.managerMobile && !targets.includes(account.managerMobile)) {
    targets.unshift(account.managerMobile);
  }
  if (!targets.length) {
    console.log("[BILLBOARD] Pool alert skipped — no manager mobile configured.");
    return { sent: false, reason: "manager_phone_missing", route: "pool" };
  }

  const body =
    `New Billboard pool lead: ${who}` +
    (snippet ? ` — "${snippet}"` : "") +
    `. Code: DEALER / general pool. Open Conversations to claim.`;

  const sends = [];
  for (const to of targets) {
    sends.push(await sendAlertSms(account, to, body));
  }
  const sentAny = sends.some((s) => s.sent);
  if (sentAny) {
    console.log(`[BILLBOARD] Pool alert sent to ${sends.filter((s) => s.sent).map((s) => s.to).join(", ")}.`);
  }
  return {
    sent: sentAny,
    route: "pool",
    target: "manager",
    sends,
  };
}

module.exports = {
  sendBillboardLeadAlert,
};
