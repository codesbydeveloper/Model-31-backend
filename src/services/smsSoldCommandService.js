const pool = require("../config/database");
const Lead = require("../models/Lead");
const MerchandisingVehicle = require("../models/MerchandisingVehicle");
const { normalizePhone } = require("../utils/smsPhone");

function parseAlertPhones(raw, managerMobile) {
  const list = [];
  const manager = normalizePhone(managerMobile);
  if (manager) list.push(manager);
  const text = String(raw || "").trim();
  if (!text) return [...new Set(list)];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      parsed.forEach((item) => {
        const phone = normalizePhone(item);
        if (phone) list.push(phone);
      });
      return [...new Set(list)];
    }
  } catch {
    // comma / whitespace separated
  }
  text.split(/[,;\s]+/).forEach((item) => {
    const phone = normalizePhone(item);
    if (phone) list.push(phone);
  });
  return [...new Set(list)];
}

function isManagerSender(fromNumber, account) {
  const from = normalizePhone(fromNumber) || String(fromNumber || "").trim();
  if (!from) return false;
  const allowed = parseAlertPhones(account.salesAlertPhones, account.managerMobile);
  return allowed.includes(from);
}

function parseSoldTarget(body) {
  const text = String(body || "").trim();
  const match = text.match(/^sold\s+(.+)$/i);
  if (!match) return null;
  const raw = match[1].trim();
  if (!raw) return null;
  const phone = normalizePhone(raw);
  if (phone) return { kind: "phone", value: phone, raw };
  const stock = raw.replace(/^#/, "").trim();
  if (!stock) return null;
  return { kind: "stock", value: stock, raw };
}

async function optOutPhone(dealershipId, phone) {
  if (!dealershipId || !phone) return;
  await pool.query(
    `INSERT IGNORE INTO sms_opt_outs (dealership_id, phone_number) VALUES (?, ?)`,
    [dealershipId, phone]
  );
}

async function markVehicleSold(dealershipId, stockOrVin) {
  const vehicle = await MerchandisingVehicle.findById(stockOrVin, dealershipId);
  if (!vehicle || vehicle.dealershipId !== dealershipId) return null;
  await MerchandisingVehicle.update(vehicle.id, { ...vehicle, status: "SOLD" });
  return MerchandisingVehicle.findById(vehicle.id, dealershipId);
}

async function markBuyerSold(dealershipId, phone) {
  const lead = await Lead.findByPhone(dealershipId, phone);
  if (!lead) return null;
  if (String(lead.status || "").toUpperCase() !== "CLOSED") {
    await Lead.updateStatus(lead.id, "CLOSED");
  }
  await optOutPhone(dealershipId, phone);
  return Lead.findById(lead.id);
}

async function handleManagerSold({ message, account }) {
  const target = parseSoldTarget(message.body);
  if (!target) return null;
  if (!isManagerSender(message.from_number, account)) {
    return {
      handled: true,
      authorized: false,
      reply: "Only registered manager numbers can mark SOLD.",
    };
  }

  const { recordSoldAttribution, SOURCES, normalizeVin } = require("./soldAttributionService");

  if (target.kind === "phone") {
    const lead = await markBuyerSold(account.dealershipId, target.value);
    if (!lead) {
      return {
        handled: true,
        authorized: true,
        reply: `No buyer found for ${target.value}.`,
      };
    }
    await recordSoldAttribution({
      dealershipId: account.dealershipId,
      vin: normalizeVin(lead.vehicle),
      vehicleTitle: lead.vehicle || "",
      buyerName: lead.customerName || "",
      buyerPhone: lead.customerPhone || target.value,
      attributionSource: SOURCES.MANAGER_SMS_SOLD,
      soldAt: new Date(),
      leadId: lead.id,
    });
    return {
      handled: true,
      authorized: true,
      reply: `Marked sold: ${lead.customerName || target.value}. Texts stopped for that number.`,
      lead,
    };
  }

  const vehicle = await markVehicleSold(account.dealershipId, target.value);
  if (!vehicle) {
    return {
      handled: true,
      authorized: true,
      reply: `No vehicle found for stock ${target.value}.`,
    };
  }
  await recordSoldAttribution({
    dealershipId: account.dealershipId,
    vin: normalizeVin(vehicle.vin),
    stockNumber: vehicle.stockNumber || target.value,
    vehicleTitle: vehicle.vehicle || "",
    buyerName: "",
    buyerPhone: "",
    attributionSource: SOURCES.MANAGER_SMS_SOLD,
    soldAt: new Date(),
    leadId: null,
  });
  return {
    handled: true,
    authorized: true,
    reply: `Marked sold: ${vehicle.stockNumber || target.value} ${vehicle.vehicle || ""}`.trim(),
    vehicle,
  };
}

module.exports = {
  parseAlertPhones,
  isManagerSender,
  parseSoldTarget,
  handleManagerSold,
  markVehicleSold,
  markBuyerSold,
  optOutPhone,
};
