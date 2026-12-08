/**
 * STEP 7: Service → sales equity mining.
 * Car in service → trade-in offer SMS → buyer replies → Sales Manager SMS alert.
 */
const pool = require("../config/database");
const Conversation = require("../models/Conversation");
const Lead = require("../models/Lead");
const { normalizePhone, formatDisplayPhone } = require("../utils/smsPhone");
const { parseAlertPhones } = require("./smsSoldCommandService");
const { sendSms } = require("./smsCarrierService");

const OFFER_SENT = "offer_sent";
const MANAGER_ALERTED = "manager_alerted";

function tradeInOfferText({ dealerName, customerName, vehicle }) {
  const who = customerName ? `Hi ${String(customerName).trim().split(/\s+/)[0]}, ` : "";
  const car = vehicle ? `Your ${vehicle}` : "Your car";
  const shop = String(dealerName || "the dealership").trim() || "the dealership";
  return (
    `${who}${shop} here. ${car} is in for service — want a free trade-in appraisal while you wait? ` +
    `Reply YES and a manager will help, or reply STOP to opt out.`
  );
}

function isAffirmativeServiceReply(text) {
  const raw = String(text || "").trim().toLowerCase();
  if (!raw) return false;
  if (/^(yes|y|yeah|yep|sure|ok|okay|please|interested|sounds good)\b/i.test(raw)) {
    return true;
  }
  return /\b(trade[\s-]?in|appraisal|upgrade|value|yes)\b/i.test(raw);
}

async function markServiceOfferSent(leadId) {
  if (!leadId) return;
  await pool.query(
    `UPDATE leads
     SET service_sales_status = ?,
         service_sales_offered_at = UTC_TIMESTAMP(),
         source = CASE WHEN source IS NULL OR source = '' THEN 'Service' ELSE source END,
         notes = CASE
           WHEN notes IS NULL OR notes = '' THEN 'Service check-in trade-in offer'
           ELSE notes
         END
     WHERE id = ?`,
    [OFFER_SENT, leadId]
  );
}

async function getServiceSalesStatus(leadId) {
  if (!leadId) return null;
  const [rows] = await pool.query(
    `SELECT service_sales_status, service_sales_offered_at, service_sales_alerted_at,
            customer_name, customer_phone, vehicle, trade_in
     FROM leads WHERE id = ? LIMIT 1`,
    [leadId]
  );
  return rows[0] || null;
}

async function isPendingServiceSalesReply(leadId) {
  const row = await getServiceSalesStatus(leadId);
  return Boolean(row && row.service_sales_status === OFFER_SENT);
}

/**
 * Alert Sales Manager cell as soon as the service buyer replies.
 * Returns { alerted, phones, body }.
 */
async function alertManagerOnServiceReply({ account, lead, buyerText }) {
  if (!account?.dealershipId || !lead?.id) {
    return { alerted: false, reason: "missing" };
  }

  const statusRow = await getServiceSalesStatus(lead.id);
  if (!statusRow || statusRow.service_sales_status !== OFFER_SENT) {
    return { alerted: false, reason: "not_pending" };
  }
  if (statusRow.service_sales_alerted_at) {
    return { alerted: false, reason: "already_alerted" };
  }

  const phones = parseAlertPhones(account.salesAlertPhones, account.managerMobile);
  if (!phones.length) {
    await pool.query(
      `UPDATE leads
       SET service_sales_status = ?, service_sales_alerted_at = UTC_TIMESTAMP()
       WHERE id = ?`,
      [MANAGER_ALERTED, lead.id]
    );
    return { alerted: false, reason: "no_manager_phone" };
  }

  const name = lead.customerName || statusRow.customer_name || "Customer";
  const phone =
    formatDisplayPhone(lead.customerPhone || statusRow.customer_phone) ||
    lead.customerPhone ||
    statusRow.customer_phone ||
    "";
  const vehicle = lead.vehicle || statusRow.vehicle || statusRow.trade_in || "their vehicle";
  const snippet = String(buyerText || "").trim().slice(0, 120);
  const body =
    `Service→Sales: ${name} (${phone}) replied about a trade-in on ${vehicle}` +
    (snippet ? `: "${snippet}"` : ".") +
    ` Follow up while they're in the shop.`;

  const sentTo = [];
  for (const to of phones) {
    try {
      await sendSms(account, { to, body });
      sentTo.push(to);
    } catch (err) {
      console.error(`[SERVICE→SALES] Manager alert to ${to} failed:`, err.message);
    }
  }

  await pool.query(
    `UPDATE leads
     SET service_sales_status = ?, service_sales_alerted_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [MANAGER_ALERTED, lead.id]
  );

  return {
    alerted: sentTo.length > 0,
    phones: sentTo,
    body,
    affirmative: isAffirmativeServiceReply(buyerText),
  };
}

/**
 * Persist offer into Inbox thread.
 */
async function recordServiceOfferThread(leadId, offerText) {
  if (!leadId || !offerText) return;
  await Conversation.createMessage({
    leadId,
    senderType: "AI",
    message: offerText,
    channel: "sms",
  });
}

module.exports = {
  OFFER_SENT,
  MANAGER_ALERTED,
  tradeInOfferText,
  isAffirmativeServiceReply,
  markServiceOfferSent,
  getServiceSalesStatus,
  isPendingServiceSalesReply,
  alertManagerOnServiceReply,
  recordServiceOfferThread,
  normalizePhone,
};
