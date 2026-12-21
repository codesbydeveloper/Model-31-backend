const pool = require("../config/database");
const AppError = require("../utils/AppError");
const { encryptToken, decryptToken } = require("../utils/tokenCrypto");
const { normalizePhone } = require("../utils/smsPhone");
const {
  PROVIDERS,
  canonicalProvider,
  publicWebhookUrl,
  registerInboundWebhook,
  registerVoiceWebhook,
  sendSms,
} = require("./smsCarrierService");
const { syncDealershipA2pStatus } = require("./smsA2pSyncService");
const {
  inboundAddress,
  serviceInboundAddress,
  cleanInboundEmail,
} = require("./emailAiService");

const ALERT_CELL_LABEL = "Cell phone for buyer arrival alerts";
const SENIOR_CLOSER_CELL_LABEL =
  "Senior Closer cell (optional — AI redirect / CALL alerts)";
const ALERT_EMAIL_LABEL = "Manager email for deal sheets";
const CONNECT_TEST_TEXT = "Model 31 is connected. You'll get lot-arrival alerts here.";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function smsStatusOf(row) {
  if (!row?.sms_provider || !row?.sms_phone_number) return null;
  return String(row.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED"
    ? "DISCONNECTED"
    : "CONNECTED";
}

const A2P_STATUSES = ["registered", "pending", "none"];

function normalizeA2pStatus(value, fallback = "none") {
  const status = String(value || "").trim().toLowerCase();
  if (A2P_STATUSES.includes(status)) return status;
  return fallback;
}

function tcpaFields(row) {
  const legalName = String(row?.legal_name || "").trim();
  const smsA2pStatus = normalizeA2pStatus(row?.sms_a2p_status, "none");
  const previewName = legalName || String(row?.name || "").trim() || "your dealership";
  return {
    legalName,
    smsA2pStatus,
    a2pStatus: smsA2pStatus,
    firstMessagePreview: `${previewName}: Hi, thanks for contacting us. Reply STOP to opt out`,
  };
}

function emailFields(row) {
  const intakeEmail =
    cleanInboundEmail(row?.inbound_email) || inboundAddress(row?.id);
  const serviceInboundEmail =
    cleanInboundEmail(row?.service_inbound_email) || serviceInboundAddress(row?.id);
  const crmAdfEmail = String(row?.crm_adf_email || "").trim();
  return {
    inboundEmail: intakeEmail,
    intakeEmail,
    serviceInboundEmail,
    dailyCrmFeedEmail: intakeEmail,
    crmAdfEmail,
  };
}

function profileAppIdFields(row) {
  const value = row?.sms_profile_id ? String(row.sms_profile_id) : "";
  // Step 10: Profile / App ID (Telnyx / Sinch / Bandwidth) — same stored value, FE aliases
  return {
    carrierProfileId: value || null,
    profileAppId: value,
    profileId: value,
    appId: value,
    sms_profile_id: value || null,
  };
}

function publicAccount(row, extra = {}) {
  const status = smsStatusOf(row);
  const connected = status === "CONNECTED";
  return {
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid || "",
    phoneNumber: row.sms_phone_number || "",
    managerMobile: row.sms_manager_mobile || "",
    managerMobileLabel: ALERT_CELL_LABEL,
    seniorCloserMobile: row.senior_closer_mobile || "",
    seniorCloserMobileLabel: SENIOR_CLOSER_CELL_LABEL,
    managerEmail: row.sms_manager_email || "",
    managerEmailLabel: ALERT_EMAIL_LABEL,
    timezone: row.timezone || "America/New_York",
    ...profileAppIdFields(row),
    hasAuthToken: Boolean(row.sms_auth_token),
    planType: row.plan_type || null,
    emailAiEnabled: Boolean(Number(row.email_ai_enabled)),
    ...emailFields(row),
    ...tcpaFields(row),
    status,
    connected,
    lastUpdated: row.updated_at || null,
    canConnect: status === "DISCONNECTED",
    canDisconnect: connected,
    canEdit: true,
    canDelete: true,
    ...extra,
  };
}

function disconnectedAccount(row, extra = {}) {
  return {
    connected: false,
    planType: row.plan_type || null,
    emailAiEnabled: Boolean(Number(row.email_ai_enabled)),
    ...emailFields(row),
    ...profileAppIdFields(row),
    managerMobile: row.sms_manager_mobile || "",
    managerMobileLabel: ALERT_CELL_LABEL,
    seniorCloserMobile: row.senior_closer_mobile || "",
    seniorCloserMobileLabel: SENIOR_CLOSER_CELL_LABEL,
    managerEmail: row.sms_manager_email || "",
    managerEmailLabel: ALERT_EMAIL_LABEL,
    ...tcpaFields(row),
    ...extra,
  };
}

async function loadRow(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, legal_name, timezone, plan_type, email_ai_enabled,
            inbound_email, service_inbound_email, crm_adf_email,
            sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_a2p_status, sms_manager_mobile, senior_closer_mobile,
            sms_manager_email, sms_profile_id, sms_status, updated_at
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

function readLegalName(body, current) {
  if (body.legalName === undefined && body.legal_name === undefined) {
    return current?.legal_name == null ? null : String(current.legal_name).trim();
  }
  const raw = body.legalName !== undefined ? body.legalName : body.legal_name;
  return String(raw || "").trim();
}

function readA2pStatus(body, current) {
  if (
    body.smsA2pStatus === undefined &&
    body.sms_a2p_status === undefined &&
    body.a2pStatus === undefined &&
    body.a2p_status === undefined
  ) {
    return normalizeA2pStatus(current?.sms_a2p_status, "none");
  }
  const raw =
    body.smsA2pStatus !== undefined
      ? body.smsA2pStatus
      : body.sms_a2p_status !== undefined
        ? body.sms_a2p_status
        : body.a2pStatus !== undefined
          ? body.a2pStatus
          : body.a2p_status;
  const status = normalizeA2pStatus(raw, "");
  if (!status) {
    throw new AppError("smsA2pStatus must be registered, pending, or none", 400);
  }
  return status;
}

function readCrmAdfEmail(body, current) {
  if (body.crmAdfEmail === undefined && body.crm_adf_email === undefined) {
    return String(current?.crm_adf_email || "").trim();
  }
  const raw = body.crmAdfEmail !== undefined ? body.crmAdfEmail : body.crm_adf_email;
  return String(raw || "").trim().toLowerCase();
}

function optionalCrmAdfEmail(email) {
  if (!email) return "";
  if (email.length > 191 || !EMAIL_PATTERN.test(email)) {
    throw new AppError("CRM ADF email must be a valid email address", 400);
  }
  return email;
}

function bodyHasProfileAppId(body = {}) {
  return (
    body.carrierProfileId !== undefined ||
    body.profileAppId !== undefined ||
    body.profileId !== undefined ||
    body.appId !== undefined ||
    body.sms_profile_id !== undefined ||
    body.messagingProfileId !== undefined
  );
}

/**
 * Step 10: read Profile / App ID from any FE alias.
 * undefined = leave existing; null/"" = clear.
 */
function readCarrierProfileId(body, current) {
  if (!bodyHasProfileAppId(body)) {
    const existing = current?.sms_profile_id;
    return existing == null || String(existing).trim() === ""
      ? null
      : String(existing).trim();
  }
  const raw =
    body.carrierProfileId !== undefined
      ? body.carrierProfileId
      : body.profileAppId !== undefined
        ? body.profileAppId
        : body.profileId !== undefined
          ? body.profileId
          : body.appId !== undefined
            ? body.appId
            : body.messagingProfileId !== undefined
              ? body.messagingProfileId
              : body.sms_profile_id;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const value = String(raw).trim();
  if (value.length > 255) {
    throw new AppError("Profile / App ID is too long", 400);
  }
  return value;
}

function wantsSettingsOnlyFields(body) {
  return (
    body.managerMobile !== undefined ||
    body.managerPhone !== undefined ||
    body.alertPhone !== undefined ||
    body.cellPhone !== undefined ||
    body.seniorCloserMobile !== undefined ||
    body.senior_closer_mobile !== undefined ||
    body.seniorCloserPhone !== undefined ||
    body.managerEmail !== undefined ||
    body.email !== undefined ||
    body.crmAdfEmail !== undefined ||
    body.crm_adf_email !== undefined ||
    body.legalName !== undefined ||
    body.legal_name !== undefined ||
    body.smsA2pStatus !== undefined ||
    body.sms_a2p_status !== undefined ||
    body.a2pStatus !== undefined ||
    body.a2p_status !== undefined ||
    bodyHasProfileAppId(body)
  );
}

async function ensureIntakeEmails(dealershipId, current) {
  const intake = cleanInboundEmail(current?.inbound_email) || inboundAddress(dealershipId);
  const service =
    cleanInboundEmail(current?.service_inbound_email) || serviceInboundAddress(dealershipId);
  if (
    cleanInboundEmail(current?.inbound_email) === intake &&
    cleanInboundEmail(current?.service_inbound_email) === service
  ) {
    return current;
  }
  await pool.query(
    `UPDATE dealerships
     SET inbound_email = COALESCE(NULLIF(TRIM(inbound_email), ''), ?),
         service_inbound_email = COALESCE(NULLIF(TRIM(service_inbound_email), ''), ?),
         email_ai_enabled = 1
     WHERE id = ?`,
    [intake, service, dealershipId]
  );
  return loadRow(dealershipId);
}

async function saveSettingsFields(dealershipId, body, current) {
  const withEmails = await ensureIntakeEmails(dealershipId, current);
  const legalName = readLegalName(body, withEmails);
  if (legalName && legalName.length > 191) {
    throw new AppError("Legal dealership name must be 191 characters or less", 400);
  }
  const smsA2pStatus = readA2pStatus(body, withEmails);

  let managerMobile = withEmails.sms_manager_mobile || "";
  if (
    body.managerMobile !== undefined ||
    body.managerPhone !== undefined ||
    body.alertPhone !== undefined ||
    body.cellPhone !== undefined
  ) {
    managerMobile = requireManagerMobile(
      readManagerMobile(body, withEmails),
      withEmails.sms_phone_number || ""
    );
  }

  let seniorCloserMobile = withEmails.senior_closer_mobile || "";
  if (
    body.seniorCloserMobile !== undefined ||
    body.senior_closer_mobile !== undefined ||
    body.seniorCloserPhone !== undefined
  ) {
    seniorCloserMobile = optionalSeniorCloserMobile(
      readSeniorCloserMobile(body, withEmails),
      withEmails.sms_phone_number || ""
    );
  }

  let managerEmail = String(withEmails.sms_manager_email || "").trim();
  if (body.managerEmail !== undefined || body.email !== undefined) {
    managerEmail = optionalManagerEmail(readManagerEmail(body, withEmails));
  }

  let crmAdfEmail = String(withEmails.crm_adf_email || "").trim();
  if (body.crmAdfEmail !== undefined || body.crm_adf_email !== undefined) {
    crmAdfEmail = optionalCrmAdfEmail(readCrmAdfEmail(body, withEmails));
  }

  // Step 10: Profile / App ID can save alone inside the carrier keys box.
  const carrierProfileId = readCarrierProfileId(body, withEmails);

  await pool.query(
    `UPDATE dealerships
     SET legal_name = ?,
         sms_a2p_status = ?,
         sms_manager_mobile = ?,
         senior_closer_mobile = ?,
         sms_manager_email = ?,
         crm_adf_email = ?,
         sms_profile_id = ?
     WHERE id = ?`,
    [
      legalName || null,
      smsA2pStatus,
      managerMobile || null,
      seniorCloserMobile || null,
      managerEmail || null,
      crmAdfEmail || null,
      carrierProfileId,
      dealershipId,
    ]
  );

  const saved = await loadRow(dealershipId);
  if (saved?.sms_provider && saved?.sms_phone_number) {
    return publicAccount(saved, { message: "Settings saved." });
  }
  return disconnectedAccount(saved, { message: "Settings saved." });
}

function readSeniorCloserMobile(body, current) {
  const raw =
    body.seniorCloserMobile !== undefined
      ? body.seniorCloserMobile
      : body.senior_closer_mobile !== undefined
        ? body.senior_closer_mobile
        : body.seniorCloserPhone;
  if (raw === undefined) return current?.senior_closer_mobile || "";
  const text = String(raw || "").trim();
  if (!text) return "";
  return normalizePhone(text) || "";
}

function optionalSeniorCloserMobile(phone, dealershipPhone) {
  const value = String(phone || "").trim();
  if (!value) return "";
  if (!/^\+[1-9]\d{7,14}$/.test(value)) {
    throw new AppError(
      "Senior Closer cell must start with + and the country code, like +13059998888",
      400
    );
  }
  if (dealershipPhone && value === dealershipPhone) {
    throw new AppError(
      "Senior Closer cell must be a personal cell — not the dealership SMS number",
      400
    );
  }
  return value;
}

function readManagerMobile(body, current) {
  const raw =
    body.managerMobile !== undefined
      ? body.managerMobile
      : body.managerPhone !== undefined
        ? body.managerPhone
        : body.alertPhone !== undefined
          ? body.alertPhone
          : body.cellPhone;
  if (raw === undefined) return current?.sms_manager_mobile || "";
  return normalizePhone(raw);
}

function requireManagerMobile(phone, dealershipPhone) {
  if (!phone) {
    throw new AppError(`${ALERT_CELL_LABEL} is required`, 400);
  }
  if (dealershipPhone && phone === dealershipPhone) {
    throw new AppError(
      `${ALERT_CELL_LABEL} must be a personal cell, not the dealership phone`,
      400
    );
  }
  return phone;
}

function readManagerEmail(body, current) {
  const raw = body.managerEmail !== undefined ? body.managerEmail : body.email;
  if (raw === undefined) return String(current?.sms_manager_email || "").trim();
  return String(raw || "").trim();
}

function optionalManagerEmail(email) {
  const value = String(email || "").trim();
  if (!value) return "";
  if (value.length > 191 || !EMAIL_PATTERN.test(value)) {
    throw new AppError("Manager email must be a valid email address", 400);
  }
  return value;
}

async function sendConnectTest(row, plainToken) {
  const to = row.sms_manager_mobile;
  if (!to) return { alertSent: false, alertMessage: `${ALERT_CELL_LABEL} is required` };
  let authToken = plainToken || "";
  if (!authToken) {
    try {
      authToken = decryptToken(row.sms_auth_token);
    } catch (err) {
      return { alertSent: false, alertMessage: err.message || "Saved SMS secret could not be read" };
    }
  }
  if (!authToken) {
    return { alertSent: false, alertMessage: "Secret key is required to send the test text" };
  }
  try {
    await sendSms(
      {
        providerType: row.sms_provider,
        accountSid: row.sms_account_sid,
        authToken,
        phoneNumber: row.sms_phone_number,
        carrierProfileId: row.sms_profile_id || null,
      },
      { to, body: CONNECT_TEST_TEXT }
    );
    console.log(`[SMS] ${row.name}: connect test sent to ${to}.`);
    return { alertSent: true, alertMessage: `Test text sent to ${to}.` };
  } catch (err) {
    console.error(`[SMS] ${row.name}: connect test failed:`, err.message);
    return { alertSent: false, alertMessage: err.message || "The test text could not be sent" };
  }
}

async function getSmsAccount(dealershipId) {
  // Auto-sync A2P badge from Twilio when Settings loads (Option 2).
  if (String(dealershipId || "").trim()) {
    await syncDealershipA2pStatus(dealershipId).catch((err) => {
      console.error(`[A2P] ${dealershipId}: settings sync skipped:`, err.message);
    });
  }

  const loaded = await loadRow(dealershipId);
  if (!loaded) throw new AppError("Dealership not found", 404);
  const row = await ensureIntakeEmails(dealershipId, loaded);
  if (!row.sms_provider || !row.sms_phone_number) {
    return disconnectedAccount(row);
  }
  return publicAccount(row);
}

async function saveSmsAccount(dealershipId, body) {
  const current = await loadRow(dealershipId);
  if (!current) throw new AppError("Dealership not found", 404);

  // Screen 1 can save manager/CRM/TCPA without re-sending carrier keys.
  const wantsSmsFields =
    body.providerType !== undefined ||
    body.accountSid !== undefined ||
    body.phoneNumber !== undefined ||
    body.authToken !== undefined;
  if (!wantsSmsFields && wantsSettingsOnlyFields(body)) {
    return saveSettingsFields(dealershipId, body, current);
  }

  const providerType = canonicalProvider(body.providerType);
  if (!providerType) {
    throw new AppError(`providerType must be one of: ${PROVIDERS.join(", ")}`, 400);
  }

  const accountSid = String(body.accountSid || "").trim();
  if (!accountSid) throw new AppError("Account key is required", 400);
  if (accountSid.length > 255) throw new AppError("Account key is too long", 400);

  const phoneNumber = normalizePhone(body.phoneNumber);
  if (!phoneNumber) {
    throw new AppError("Phone number must be a valid number, like +13051112222", 400);
  }

  const managerMobile = requireManagerMobile(readManagerMobile(body, current), phoneNumber);
  // STEP 6: Senior Closer cell is optional; empty → alerts fall back to manager phones.
  const seniorCloserMobile = optionalSeniorCloserMobile(
    readSeniorCloserMobile(body, current),
    phoneNumber
  );
  // Screen 1: Manager Email is optional.
  const managerEmail = optionalManagerEmail(readManagerEmail(body, current));
  const crmAdfEmail = optionalCrmAdfEmail(readCrmAdfEmail(body, current));

  const timezone = String(body.timezone || current.timezone || "America/New_York").trim();
  if (!timezone) throw new AppError("Timezone is required", 400);
  try {
    Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new AppError("Timezone is not valid", 400);
  }

  // Step 10: keep existing Profile / App ID when field omitted on full save.
  const carrierProfileId = readCarrierProfileId(body, current);
  if ((providerType === "Sinch" || providerType === "Bandwidth") && !carrierProfileId) {
    throw new AppError("Profile / App ID is required for Sinch and Bandwidth", 400);
  }

  const tokenSent = body.authToken !== undefined && body.authToken !== null && String(body.authToken).trim() !== "";
  let encryptedToken = null;
  if (tokenSent) {
    encryptedToken = encryptToken(String(body.authToken).trim());
  } else if (!current.sms_auth_token) {
    throw new AppError("Secret key is required", 400);
  }

  const [taken] = await pool.query(
    `SELECT id FROM dealerships WHERE sms_phone_number = ? AND id <> ? LIMIT 1`,
    [phoneNumber, dealershipId]
  );
  if (taken.length) {
    throw new AppError("That phone number is already used by another dealership", 409);
  }

  const legalName = readLegalName(body, current);
  if (legalName && legalName.length > 191) {
    throw new AppError("Legal dealership name must be 191 characters or less", 400);
  }
  const smsA2pStatus = readA2pStatus(body, current);
  const hadInboundEmail = Boolean(cleanInboundEmail(current.inbound_email));
  const intakeEmail = cleanInboundEmail(current.inbound_email) || inboundAddress(dealershipId);
  const serviceEmail =
    cleanInboundEmail(current.service_inbound_email) || serviceInboundAddress(dealershipId);
  const emailAiEnabled = hadInboundEmail ? (Number(current.email_ai_enabled) ? 1 : 0) : 1;

  await pool.query(
    `UPDATE dealerships
     SET sms_provider = ?,
         sms_account_sid = ?,
         sms_auth_token = COALESCE(?, sms_auth_token),
         sms_phone_number = ?,
         sms_manager_mobile = ?,
         senior_closer_mobile = ?,
         sms_manager_email = ?,
         crm_adf_email = ?,
         inbound_email = COALESCE(NULLIF(TRIM(inbound_email), ''), ?),
         service_inbound_email = COALESCE(NULLIF(TRIM(service_inbound_email), ''), ?),
         email_ai_enabled = ?,
         sms_profile_id = ?,
         sms_status = 'CONNECTED',
         plan_type = 'full',
         timezone = ?,
         legal_name = ?,
         sms_a2p_status = ?
     WHERE id = ?`,
    [
      providerType,
      accountSid,
      encryptedToken,
      phoneNumber,
      managerMobile,
      seniorCloserMobile || null,
      managerEmail || null,
      crmAdfEmail || null,
      intakeEmail,
      serviceEmail,
      emailAiEnabled,
      carrierProfileId,
      timezone,
      legalName || null,
      smsA2pStatus,
      dealershipId,
    ]
  );

  const saved = await loadRow(dealershipId);
  const plainToken = tokenSent ? String(body.authToken).trim() : null;
  let webhook = {
    webhookRegistered: false,
    webhookUrl: publicWebhookUrl(),
    webhookMessage: "Secret key is unchanged, so the text company was not updated.",
  };
  if (plainToken) {
    webhook = await registerInboundWebhook({
      providerType,
      accountSid,
      authToken: plainToken,
      phoneNumber,
      carrierProfileId,
    });
    console.log(
      `[SMS] ${saved.name}: webhook ${webhook.webhookRegistered ? "registered" : "not registered"}. ${webhook.webhookMessage}`
    );
  }

  {
    let voiceToken = plainToken;
    if (!voiceToken && saved.sms_auth_token) {
      try {
        voiceToken = decryptToken(saved.sms_auth_token);
      } catch (err) {
        voiceToken = null;
      }
    }
    const needsToken = ["Twilio", "Telnyx", "Plivo"].includes(providerType);
    if (!needsToken || voiceToken) {
      const voice = await registerVoiceWebhook({
        providerType,
        accountSid,
        authToken: voiceToken || "",
        phoneNumber,
        carrierProfileId,
      });
      webhook = {
        ...webhook,
        voiceWebhookRegistered: Boolean(voice.webhookRegistered),
        voiceWebhookUrl: voice.webhookUrl,
        voiceSpanish: voice.voiceSpanish || webhook.voiceSpanish || null,
        webhookMessage: `${webhook.webhookMessage} ${voice.webhookMessage}`.trim(),
      };
      console.log(
        `[VOICE] ${saved.name}: Voice URL ${voice.webhookRegistered ? "registered" : "not registered"}. ${voice.webhookMessage}`
      );
    }
  }

  const alert = await sendConnectTest(saved, plainToken);

  return publicAccount(saved, { ...webhook, ...alert });
}

function assertSavedAccount(row) {
  if (!row) throw new AppError("Dealership not found", 404);
  if (!row.sms_provider || !row.sms_phone_number) {
    throw new AppError("No text account is saved", 404);
  }
  return row;
}

async function disconnectSmsAccount(dealershipId) {
  const row = assertSavedAccount(await loadRow(dealershipId));
  if (smsStatusOf(row) === "DISCONNECTED") {
    throw new AppError("Text account is already disconnected", 400);
  }
  await pool.query(
    `UPDATE dealerships SET sms_status = 'DISCONNECTED' WHERE id = ?`,
    [dealershipId]
  );
  return publicAccount(await loadRow(dealershipId), {
    message: "Text account disconnected. Keys are saved. Connect again to resume texts.",
  });
}

async function connectSmsAccount(dealershipId) {
  const row = assertSavedAccount(await loadRow(dealershipId));
  if (smsStatusOf(row) === "CONNECTED") {
    throw new AppError("Text account is already connected", 400);
  }
  requireManagerMobile(row.sms_manager_mobile || "", row.sms_phone_number);
  optionalManagerEmail(row.sms_manager_email || "");
  await pool.query(
    `UPDATE dealerships SET sms_status = 'CONNECTED', plan_type = 'full' WHERE id = ?`,
    [dealershipId]
  );
  const saved = await loadRow(dealershipId);
  const alert = await sendConnectTest(saved);
  let voice = {};
  try {
    let token = "";
    if (saved.sms_auth_token) {
      try {
        token = decryptToken(saved.sms_auth_token);
      } catch (err) {
        token = "";
      }
    }
    const registered = await registerVoiceWebhook({
      providerType: saved.sms_provider,
      accountSid: saved.sms_account_sid,
      authToken: token,
      phoneNumber: saved.sms_phone_number,
      carrierProfileId: saved.sms_profile_id,
    });
    voice = {
      voiceWebhookRegistered: Boolean(registered.webhookRegistered),
      voiceWebhookUrl: registered.webhookUrl,
      webhookMessage: registered.webhookMessage,
      voiceSpanish: registered.voiceSpanish || null,
    };
    console.log(
      `[VOICE] ${saved.name}: connect Voice URL ${registered.webhookRegistered ? "registered" : "not registered"}. ${registered.webhookMessage}`
    );
  } catch (err) {
    voice = {
      voiceWebhookRegistered: false,
      webhookMessage: "Voice webhook could not be set.",
    };
  }
  return publicAccount(saved, {
    message: "Text account connected.",
    ...alert,
    ...voice,
  });
}

async function deleteSmsAccount(dealershipId) {
  assertSavedAccount(await loadRow(dealershipId));
  await pool.query(
    `UPDATE dealerships
     SET sms_provider = NULL,
         sms_account_sid = NULL,
         sms_auth_token = NULL,
         sms_phone_number = NULL,
         sms_manager_mobile = NULL,
         senior_closer_mobile = NULL,
         sms_manager_email = NULL,
         sms_profile_id = NULL,
         sms_status = NULL
     WHERE id = ?`,
    [dealershipId]
  );
  return {
    connected: false,
    message: "Text account deleted.",
  };
}

module.exports = {
  getSmsAccount,
  saveSmsAccount,
  disconnectSmsAccount,
  connectSmsAccount,
  deleteSmsAccount,
  loadRow,
};
