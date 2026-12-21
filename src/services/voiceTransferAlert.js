/**
 * STEP 5 missed-transfer SMS to the buyer.
 * Never texts the Manager. TCPA guard runs before send.
 */
const pool = require("../config/database");
const Conversation = require("../models/Conversation");
const { decryptToken } = require("../utils/tokenCrypto");
const { normalizePhone } = require("../utils/smsPhone");
const smsCarrierService = require("./smsCarrierService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");

async function loadDealerSmsAccount(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_profile_id, sms_status
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  const row = rows[0];
  if (!row?.sms_provider || !row.sms_phone_number || !row.sms_auth_token) return null;
  if (String(row.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED") return null;
  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch (err) {
    console.error("[VOICE] Missed SMS token could not be decrypted.");
    return null;
  }
  return {
    dealershipId: row.id,
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid,
    authToken,
    phoneNumber: row.sms_phone_number,
    carrierProfileId: row.sms_profile_id || null,
  };
}

async function sendBuyerMissedSms({ dealershipId, leadId, phone, body, now } = {}) {
  const buyerPhone = normalizePhone(phone) || String(phone || "").trim();
  if (!dealershipId || !leadId || !buyerPhone) {
    return { sent: false, reason: "NO_BUYER_PHONE" };
  }

  const account = await loadDealerSmsAccount(dealershipId);
  if (!account) return { sent: false, reason: "SMS_NOT_READY" };
  const guard = await tcpaConsentGuard({
    dealershipId,
    leadId,
    phone: buyerPhone,
    path: "voice_missed",
    now: now instanceof Date ? now : new Date(),
  });
  if (!guard.allowed) {
    return { sent: false, reason: guard.reason || "BLOCKED", action: guard.action };
  }

  const text = String(body || "").trim();
  if (!text) return { sent: false, reason: "EMPTY_SMS" };

  try {
    await smsCarrierService.sendSms(account, { to: guard.phone || buyerPhone, body: text });
  } catch (err) {
    console.error("[VOICE] Missed buyer SMS failed:", err.message);
    return { sent: false, reason: "SEND_FAILED", error: err.message };
  }

  try {
    await Conversation.createMessage({
      leadId,
      senderType: "AI",
      message: text,
      channel: "sms",
    });
  } catch (err) {
    console.error("[VOICE] Missed SMS inbox save failed:", err.message);
  }

  return { sent: true, phone: guard.phone || buyerPhone };
}

async function sendCloserCallbackSms({ dealershipId, closerPhone, body } = {}) {
  const to = normalizePhone(closerPhone) || String(closerPhone || "").trim();
  const text = String(body || "").trim();
  if (!dealershipId || !to || !text) {
    return { sent: false, reason: "MISSING_CLOSER_OR_BODY" };
  }
  const account = await loadDealerSmsAccount(dealershipId);
  if (!account) return { sent: false, reason: "SMS_NOT_READY" };
  try {
    await smsCarrierService.sendSms(account, { to, body: text });
    return { sent: true, phone: to };
  } catch (err) {
    console.error("[VOICE] Closer callback SMS failed:", err.message);
    return { sent: false, reason: "SEND_FAILED", error: err.message };
  }
}

module.exports = {
  sendBuyerMissedSms,
  sendCloserCallbackSms,
};
