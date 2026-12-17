const pool = require("../config/database");
const AppError = require("../utils/AppError");
const { normalizePhone } = require("../utils/smsPhone");
const { sendTextEmail } = require("./postmarkService");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_DOMAIN = "leads.raomtech.com";

function inboundDomain() {
  const raw = String(process.env.EMAIL_AI_DOMAIN || DEFAULT_DOMAIN)
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(raw)) return DEFAULT_DOMAIN;
  return raw;
}

function inboundAddress(dealershipId) {
  const local = `dealer_${String(dealershipId || "")}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 64);
  return `${local}@${inboundDomain()}`;
}

function serviceInboundAddress(dealershipId) {
  const local = `service_${String(dealershipId || "")}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 64);
  return `${local}@${inboundDomain()}`;
}

function cleanInboundEmail(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^\/+/, "");
}

function readCrmAdfEmail(body) {
  const raw = body.crmAdfEmail !== undefined ? body.crmAdfEmail : body.crm_adf_email;
  return String(raw || "").trim().toLowerCase();
}

function readAlertPhones(body, managerMobile) {
  const raw =
    body.salesAlertPhones !== undefined
      ? body.salesAlertPhones
      : body.sales_alert_phones !== undefined
        ? body.sales_alert_phones
        : null;
  const list = [];
  const manager = normalizePhone(managerMobile);
  if (manager) list.push(manager);
  if (raw == null) return JSON.stringify([...new Set(list)]);
  const items = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(/[,;\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
  items.forEach((item) => {
    const phone = normalizePhone(item);
    if (phone) list.push(phone);
  });
  return JSON.stringify([...new Set(list)]);
}

function readName(body) {
  return String(body.name || body.dealershipName || "").trim();
}

function readMobile(body) {
  const raw =
    body.managerMobile !== undefined
      ? body.managerMobile
      : body.managerPhone !== undefined
        ? body.managerPhone
        : body.cellPhone;
  return normalizePhone(raw);
}

function readEmail(body) {
  const raw = body.managerEmail !== undefined ? body.managerEmail : body.email;
  return String(raw || "").trim().toLowerCase();
}

function publicOnboard(row, welcome) {
  return {
    planType: row.plan_type,
    emailAiEnabled: Boolean(Number(row.email_ai_enabled)),
    inboundEmail: cleanInboundEmail(row.inbound_email),
    serviceInboundEmail: cleanInboundEmail(row.service_inbound_email),
    crmAdfEmail: row.crm_adf_email || "",
    salesAlertPhones: row.sales_alert_phones || "",
    dealershipName: row.name,
    managerMobile: row.sms_manager_mobile || "",
    managerEmail: row.sms_manager_email || "",
    signupAt: row.signup_at || null,
    lastSyncedAt: row.last_synced_at || null,
    smsEnabled: false,
    welcomeEmailSent: Boolean(welcome?.sent),
    message: welcome?.sent
      ? "Email AI is on. The address was emailed to the manager."
      : "Email AI is on. The welcome email could not be sent, so copy the address from this response.",
  };
}

async function loadDealer(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, plan_type, email_ai_enabled, inbound_email, service_inbound_email,
            signup_at, last_synced_at, sms_manager_mobile, sms_manager_email, crm_adf_email,
            sales_alert_phones, sms_provider, sms_phone_number, sms_status
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

function welcomeText(address, serviceAddress) {
  return [
    "This is your Model 31 address.",
    "",
    address,
    "",
    "Service check-ins:",
    serviceAddress,
    "",
    "Paste the sales address on CarGurus and in your CRM.",
    "Texting stays off until you add Twilio.",
  ].join("\n");
}

async function getEmailAi(dealershipId) {
  const current = await loadDealer(dealershipId);
  if (!current) throw new AppError("Dealership not found", 404);
  const planType = String(current.plan_type || "").toLowerCase();
  return {
    planType: current.plan_type || null,
    emailAiEnabled: Boolean(Number(current.email_ai_enabled)),
    inboundEmail: cleanInboundEmail(current.inbound_email),
    serviceInboundEmail: cleanInboundEmail(current.service_inbound_email),
    crmAdfEmail: current.crm_adf_email || "",
    salesAlertPhones: current.sales_alert_phones || "",
    dealershipName: current.name || "",
    managerMobile: current.sms_manager_mobile || "",
    managerEmail: current.sms_manager_email || "",
    signupAt: current.signup_at || null,
    lastSyncedAt: current.last_synced_at || null,
    smsEnabled: planType === "full" || Boolean(current.sms_provider && current.sms_phone_number),
  };
}

function readEmailAiEnabled(body = {}) {
  const raw =
    body.emailAiEnabled !== undefined
      ? body.emailAiEnabled
      : body.email_ai_enabled !== undefined
        ? body.email_ai_enabled
        : body.enabled;
  if (raw === true || raw === 1 || raw === "1" || String(raw).toLowerCase() === "true") {
    return true;
  }
  if (raw === false || raw === 0 || raw === "0" || String(raw).toLowerCase() === "false") {
    return false;
  }
  return null;
}

async function setEmailAiEnabled(dealershipId, body = {}) {
  const current = await loadDealer(dealershipId);
  if (!current) throw new AppError("Dealership not found", 404);

  const enabled = readEmailAiEnabled(body);
  if (enabled == null) {
    throw new AppError("emailAiEnabled must be true", 400);
  }
  if (enabled === false) {
    throw new AppError("Email AI stays on. It cannot be turned off.", 400);
  }

  const inboundEmail = cleanInboundEmail(current.inbound_email) || inboundAddress(current.id);
  const serviceInboundEmail =
    cleanInboundEmail(current.service_inbound_email) || serviceInboundAddress(current.id);

  await pool.query(
    `UPDATE dealerships
     SET email_ai_enabled = 1,
         inbound_email = COALESCE(NULLIF(inbound_email, ''), ?),
         service_inbound_email = COALESCE(NULLIF(service_inbound_email, ''), ?),
         signup_at = COALESCE(signup_at, UTC_TIMESTAMP())
     WHERE id = ?`,
    [inboundEmail, serviceInboundEmail, current.id]
  );

  const saved = await getEmailAi(dealershipId);
  return {
    ...saved,
    emailAiEnabled: true,
    message: "Email AI is on.",
  };
}

async function onboardEmailOnly(dealershipId, body = {}) {
  const current = await loadDealer(dealershipId);
  if (!current) throw new AppError("Dealership not found", 404);

  if (String(current.plan_type || "").toLowerCase() === "full") {
    throw new AppError(
      "This dealership already has texting. Use the Twilio form on this same account.",
      400
    );
  }

  const name = readName(body);
  if (!name) throw new AppError("Dealership name is required", 400);
  if (name.length > 191) throw new AppError("Dealership name is too long", 400);

  const managerMobile = readMobile(body);
  if (!managerMobile) {
    throw new AppError("Manager cell must be a valid number, like +13059998888", 400);
  }

  const managerEmail = readEmail(body);
  if (!managerEmail || managerEmail.length > 191 || !EMAIL_PATTERN.test(managerEmail)) {
    throw new AppError("Manager email must be a valid email address", 400);
  }

  const crmAdfEmail = readCrmAdfEmail(body);
  if (crmAdfEmail && (crmAdfEmail.length > 191 || !EMAIL_PATTERN.test(crmAdfEmail))) {
    throw new AppError("CRM ADF email must be a valid email address", 400);
  }

  const address = cleanInboundEmail(current.inbound_email) || inboundAddress(current.id);
  const serviceAddress =
    cleanInboundEmail(current.service_inbound_email) || serviceInboundAddress(current.id);
  const salesAlertPhones = readAlertPhones(body, managerMobile);

  try {
    await pool.query(
      `UPDATE dealerships
       SET name = ?,
           sms_manager_mobile = ?,
           sms_manager_email = ?,
           sales_alert_phones = ?,
           crm_adf_email = ?,
           plan_type = 'email_only',
           email_ai_enabled = 1,
           inbound_email = ?,
           service_inbound_email = ?,
           signup_at = COALESCE(signup_at, UTC_TIMESTAMP())
       WHERE id = ?`,
      [
        name,
        managerMobile,
        managerEmail,
        salesAlertPhones,
        crmAdfEmail || null,
        address,
        serviceAddress,
        current.id,
      ]
    );
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      const detail = String(err.message || "");
      if (detail.includes("inbound_email") || detail.includes("service_inbound_email")) {
        throw new AppError("That inbox address is already used", 409);
      }
      throw new AppError("That dealership name is already used", 409);
    }
    throw err;
  }

  const saved = await loadDealer(current.id);
  const welcome = await sendTextEmail({
    to: managerEmail,
    subject: "Your Model 31 email address",
    text: welcomeText(saved.inbound_email, saved.service_inbound_email),
  });

  return publicOnboard(saved, welcome);
}

module.exports = {
  getEmailAi,
  setEmailAiEnabled,
  onboardEmailOnly,
  inboundAddress,
  serviceInboundAddress,
  cleanInboundEmail,
};
