/**
 * STEP 4: 1st-of-the-month OEM disclaimer refresh reminder.
 * Texts each dealership's sales_alert_phones / manager mobile.
 */
const pool = require("../config/database");
const { decryptToken } = require("../utils/tokenCrypto");
const { sendSms } = require("./smsCarrierService");
const { parseAlertPhones } = require("./smsSoldCommandService");
const { partsInZone } = require("../utils/dealerClock");

const REMINDER_BODY =
  "Model 31 Reminder: New month started—please paste your updated OEM monthly legal disclaimer in Settings so all AI price quotes stay compliant.";

const sentMonthKeys = new Set();

function monthKey(parts) {
  return `${parts.year}-${String(parts.month).padStart(2, "0")}`;
}

async function loadConnectedDealers() {
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_profile_id, sms_status, sms_manager_mobile, sales_alert_phones
     FROM dealerships
     WHERE sms_provider IS NOT NULL
       AND sms_phone_number IS NOT NULL
       AND sms_auth_token IS NOT NULL
       AND UPPER(COALESCE(sms_status, 'CONNECTED')) <> 'DISCONNECTED'`
  );
  return rows || [];
}

function toAccount(row) {
  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch {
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
    phones: parseAlertPhones(row.sales_alert_phones, row.sms_manager_mobile),
    timezone: row.timezone || "America/New_York",
  };
}

/**
 * Hourly tick: on the 1st at 9am dealer-local, send once per calendar month.
 */
async function runOemDisclaimerReminderTick(now = new Date()) {
  const { isAiPaused } = require("./aiAuthorizationService");
  if (await isAiPaused()) return { sent: 0, skipped: 0, paused: true };
  const dealers = await loadConnectedDealers();
  let sent = 0;
  let skipped = 0;

  for (const row of dealers) {
    const account = toAccount(row);
    if (!account || !account.phones.length) {
      skipped += 1;
      continue;
    }

    const parts = partsInZone(now, account.timezone);
    if (Number(parts.day) !== 1 || Number(parts.hour) !== 9) {
      continue;
    }

    const key = `${account.dealershipId}:${monthKey(parts)}`;
    if (sentMonthKeys.has(key)) {
      continue;
    }

    for (const to of account.phones) {
      try {
        await sendSms(account, { to, body: REMINDER_BODY });
        sent += 1;
      } catch (err) {
        console.error(
          `[OEM-REMINDER] SMS to ${to} for ${account.dealershipId} failed:`,
          err.message
        );
      }
    }
    sentMonthKeys.add(key);
  }

  if (sent > 0) {
    console.log(`[OEM-REMINDER] Sent ${sent} disclaimer refresh reminder(s).`);
  }
  return { sent, skipped };
}

module.exports = {
  REMINDER_BODY,
  runOemDisclaimerReminderTick,
};
