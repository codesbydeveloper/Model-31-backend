const pool = require("../config/database");
const Lead = require("../models/Lead");
const { normalizePhone } = require("../utils/smsPhone");
const { decryptToken } = require("../utils/tokenCrypto");
const { sendSms } = require("./smsCarrierService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");
const { withFirstSmsIntro, markFirstSmsSent } = require("./firstSmsService");
const { sendTextEmail } = require("./postmarkService");
const { parseXmlLead } = require("./emailInboundParse");

function tradeInText(dealerName, customerName, vehicle) {
  const who = customerName ? `Hi ${customerName}, ` : "";
  const car = vehicle ? ` your ${vehicle}` : " your car";
  return `${who}${dealerName} here.${car} is in for service — want a free trade-in appraisal while you wait? Reply YES or STOP.`;
}

async function extractCheckIn(mail, askModel) {
  if (mail?.text && /<adf|<prospect|<customer/i.test(mail.text)) {
    const parsed = parseXmlLead(mail.text);
    if (normalizePhone(parsed.phone) || parsed.email) return parsed;
  }
  if (typeof askModel === "function") {
    const extracted = await askModel(
      'Extract a service check-in. Return JSON: {"name":"","phone":"","email":"","vehicle":""}. Do not invent a phone.',
      `From: ${mail.from}\nSubject: ${mail.subject}\n\n${mail.text}`
    );
    if (extracted) {
      return {
        name: extracted.name || "",
        phone: extracted.phone || "",
        email: extracted.email || "",
        vehicle: extracted.vehicle || "",
      };
    }
  }
  const phoneMatch = String(mail.text || "").match(/\+?\d[\d\s().-]{8,}\d/);
  return {
    name: "",
    phone: phoneMatch ? phoneMatch[0] : "",
    email: "",
    vehicle: String(mail.subject || "").trim(),
  };
}

async function loadSmsAccount(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, plan_type, sms_status, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_profile_id, sms_manager_email
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

async function processServiceCheckIn(dealer, mail, askModel) {
  const fields = await extractCheckIn(mail, askModel);
  const phone = normalizePhone(fields.phone);
  const email = String(fields.email || "").trim().toLowerCase();
  if (!phone && !email) {
    return { action: "service_needs_contact", sent: false };
  }

  let lead = phone ? await Lead.findByPhone(dealer.id, phone) : null;
  if (!lead) {
    lead = await Lead.create({
      customerName: String(fields.name || email || phone || "Service guest").slice(0, 191),
      customerPhone: phone || null,
      customerEmail: email || null,
      vehicle: fields.vehicle || null,
      tradeIn: fields.vehicle || null,
      dealershipId: dealer.id,
      source: "Service",
      pipeline: "DEALERSHIP",
      status: "NEW",
      score: 55,
      tier: "Tier B",
      notes: "Service check-in trade-in offer",
    });
  } else if (fields.vehicle && !lead.vehicle) {
    await Lead.update(lead.id, { ...lead, vehicle: fields.vehicle, tradeIn: fields.vehicle });
    lead = await Lead.findById(lead.id);
  }

  const text = tradeInText(dealer.name, fields.name || lead.customerName, fields.vehicle || lead.vehicle);
  const accountRow = await loadSmsAccount(dealer.id);
  const canSms =
    accountRow &&
    String(accountRow.sms_status || "").toUpperCase() === "CONNECTED" &&
    accountRow.sms_provider &&
    accountRow.sms_phone_number &&
    accountRow.sms_auth_token &&
    phone;

  let smsGuard = null;
  if (canSms) {
    smsGuard = await tcpaConsentGuard({
      dealershipId: dealer.id,
      leadId: lead.id,
      phone,
      path: "service_tradein_sms",
    });
    if (smsGuard.allowed) {
      // B8: first SMS to this number gets the legal-name + opt-out intro.
      const intro = await withFirstSmsIntro({
        dealershipId: dealer.id,
        phone,
        body: text,
      });
      await sendSms(
        {
          providerType: accountRow.sms_provider,
          accountSid: accountRow.sms_account_sid,
          authToken: decryptToken(accountRow.sms_auth_token),
          phoneNumber: accountRow.sms_phone_number,
          carrierProfileId: accountRow.sms_profile_id || null,
        },
        { to: phone, body: intro.body }
      );
      if (intro.first) await markFirstSmsSent(dealer.id, phone);
      return { action: "service_tradein_sms", leadId: lead.id, sent: true, channel: "sms" };
    }
    if (!email) {
      return {
        action: "service_tradein_blocked",
        leadId: lead.id,
        sent: false,
        channel: null,
        tcpaAction: smsGuard.action,
        tcpaReason: smsGuard.reason,
        sendAfter: smsGuard.sendAfterSql || null,
      };
    }
  }

  if (email) {
    const sent = await sendTextEmail({
      to: email,
      from: String(dealer.inbound_email || "").trim() || undefined,
      subject: `${dealer.name} trade-in while you wait`,
      text,
    });
    return {
      action: "service_tradein_email",
      leadId: lead.id,
      sent: Boolean(sent.sent),
      channel: "email",
      ...(smsGuard
        ? { smsBlocked: true, tcpaAction: smsGuard.action, tcpaReason: smsGuard.reason }
        : {}),
    };
  }

  return { action: "service_saved", leadId: lead.id, sent: false };
}

module.exports = { processServiceCheckIn, tradeInText };
