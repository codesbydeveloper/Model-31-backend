/**
 * STEP 7: service inbox email → trade-in offer SMS (service_to_sales_upgrade).
 */
const pool = require("../config/database");
const Lead = require("../models/Lead");
const Conversation = require("../models/Conversation");
const { normalizePhone } = require("../utils/smsPhone");
const { decryptToken } = require("../utils/tokenCrypto");
const { sendSms } = require("./smsCarrierService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");
const { withFirstSmsIntro, markFirstSmsSent } = require("./firstSmsService");
const { sendTextEmail } = require("./postmarkService");
const { parseXmlLead } = require("./emailInboundParse");
const {
  tradeInOfferText,
  markServiceOfferSent,
  recordServiceOfferThread,
} = require("./serviceToSalesService");
const { processConversationalTurn } = require("./brain/model31BrainService");
const { isAiPaused } = require("./aiAuthorizationService");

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
            sms_phone_number, sms_profile_id, sms_manager_email, sms_manager_mobile, sales_alert_phones
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

async function buildTradeInOffer({ dealer, lead, fields }) {
  const vehicle = fields.vehicle || lead.vehicle || "";
  const fallback = tradeInOfferText({
    dealerName: dealer.name,
    customerName: fields.name || lead.customerName,
    vehicle,
  });

  try {
    const decision = await processConversationalTurn({
      dealershipId: dealer.id,
      dealershipName: dealer.name,
      leadId: lead.id,
      lastUserMessage: `Service check-in: ${vehicle || "customer vehicle"} is in the shop. Offer a friendly free trade-in appraisal while they wait.`,
      sales: null,
      persistBuyerPath: false,
      isServiceToSales: true,
      vehicleInterest: vehicle,
      maxReplyLen: 320,
      channel: "sms",
    });
    const text = String(decision.generatedResponse || "").trim();
    // Keep YES/STOP call-to-action for the manager-alert path.
    if (text && !/\byes\b/i.test(text)) {
      return `${text} Reply YES or STOP.`;
    }
    return text || fallback;
  } catch (err) {
    console.error("[SERVICE→SALES] Brain offer failed:", err.message);
    return fallback;
  }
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

  // Log inbound service event on the thread
  try {
    await Conversation.createMessage({
      leadId: lead.id,
      senderType: "CUSTOMER",
      message:
        String(mail.text || mail.subject || "Service check-in").trim().slice(0, 500) ||
        "Service check-in",
      channel: "email",
    });
  } catch (err) {
    console.error("[SERVICE→SALES] Thread log failed:", err.message);
  }

  if (await isAiPaused()) {
    return { action: "ai_paused", leadId: lead.id, sent: false, message: "AI automation is paused" };
  }

  const text = await buildTradeInOffer({ dealer, lead, fields });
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
      await markServiceOfferSent(lead.id);
      await recordServiceOfferThread(lead.id, intro.body);
      return {
        action: "service_tradein_sms",
        leadId: lead.id,
        sent: true,
        channel: "sms",
        strategy: "service_to_sales_upgrade",
      };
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
    if (sent.sent) {
      await markServiceOfferSent(lead.id);
      await recordServiceOfferThread(lead.id, text);
    }
    return {
      action: "service_tradein_email",
      leadId: lead.id,
      sent: Boolean(sent.sent),
      channel: "email",
      strategy: "service_to_sales_upgrade",
      ...(smsGuard
        ? { smsBlocked: true, tcpaAction: smsGuard.action, tcpaReason: smsGuard.reason }
        : {}),
    };
  }

  return { action: "service_saved", leadId: lead.id, sent: false };
}

module.exports = { processServiceCheckIn, tradeInText: tradeInOfferText };
