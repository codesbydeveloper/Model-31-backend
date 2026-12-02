const pool = require("../config/database");
const AppError = require("../utils/AppError");
const MerchandisingVehicle = require("../models/MerchandisingVehicle");
const { normalizePhone, formatDisplayPhone } = require("../utils/smsPhone");
const { parseAlertPhones } = require("./smsSoldCommandService");

function smsDeepLink(phone, body) {
  if (!phone) return "";
  return `sms:${phone}?body=${encodeURIComponent(body)}`;
}

function qrCodeUrl(deepLink) {
  if (!deepLink) return "";
  return `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(deepLink)}`;
}

function resolvePhoneMode(dealer) {
  const smsStatus = String(dealer.sms_status || "CONNECTED").toUpperCase();
  const twilioPhone = normalizePhone(dealer.sms_phone_number);
  if (twilioPhone && smsStatus !== "DISCONNECTED") {
    return { phone: twilioPhone, mode: "ai_sms_live" };
  }
  const fallback = parseAlertPhones(dealer.sales_alert_phones, dealer.sms_manager_mobile)[0] || "";
  if (fallback) return { phone: fallback, mode: "direct_manager_cell" };
  return { phone: "", mode: "no_phone" };
}

function vehicleTitle(car) {
  return (
    car.vehicle ||
    [car.year, car.make, car.model, car.trim].filter(Boolean).join(" ").trim() ||
    "Vehicle"
  );
}

function stockOf(car) {
  return String(car.stockNumber || car.stock_number || (car.vin ? car.vin.slice(-6) : "") || "")
    .toUpperCase()
    .trim();
}

function money(value) {
  const price = Number(value) || 0;
  return price > 0 ? `$${price.toLocaleString("en-US")}` : "Call/Text for VIP Price";
}

function milesText(value) {
  const miles = Number(value);
  return Number.isFinite(miles) && miles > 0
    ? `${miles.toLocaleString("en-US")} mi`
    : "Low Miles";
}

function captionPhone(phone, displayPhone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) {
    return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return displayPhone || phone || "";
}

function captionsFor({ dealerName, displayPhone, phone, title, stock, priceText, miles }) {
  const textPhone = captionPhone(phone, displayPhone);
  const fb =
    `${title} — ${priceText} | ${miles}\n` +
    `Now at ${dealerName}. Text INFO ${stock} to ${textPhone} for details, photos & availability.`;
  const x =
    `${title} — ${priceText} | ${miles} at ${dealerName}. ` +
    `Text INFO ${stock} to ${textPhone} for photos & details.`;
  const short =
    `${title} just landed at ${dealerName} — ${priceText}, ${miles}. ` +
    `Text INFO ${stock} to ${textPhone} to see it first.`;
  return {
    facebook_instagram: [fb],
    x: [x],
    tiktok: [short],
    youtube_community: [fb],
  };
}

async function loadDealer(dealerId) {
  const [rows] = await pool.query(
    `SELECT id, name, sms_phone_number, sms_manager_mobile, sales_alert_phones,
            sms_status, sms_provider
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealerId]
  );
  return rows[0] || null;
}

async function getBillboardKit(dealerId, query = {}) {
  if (!dealerId) throw new AppError("Dealership is required", 400);
  const dealer = await loadDealer(dealerId);
  if (!dealer) throw new AppError("Dealership not found", 404);

  const page = Math.max(1, Number(query.page) || 1);
  const requestedLimit = Number(query.limit ?? query.pageSize ?? query.perPage);
  const limit = Math.min(
    100,
    Math.max(1, Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 9)
  );
  const search = String(query.search ?? query.q ?? "").trim().slice(0, 100);

  const { phone, mode } = resolvePhoneMode(dealer);
  const displayPhone = phone ? formatDisplayPhone(phone) : "";
  const universalLink = smsDeepLink(phone, "VIP");
  const universalCaption = phone
    ? `Shopping for your next car at ${dealer.name}? Text VIP to ${captionPhone(phone, displayPhone)} for live deals, photos & availability.`
    : `${dealer.name} — ask us about live deals and availability.`;

  const { vehicles, pagination: vehiclePagination } =
    await MerchandisingVehicle.listByDealership(dealerId, {
      status: "LIVE",
      page,
      limit,
      search: search || undefined,
    });

  const cars = (vehicles || []).map((car) => {
    const stock = stockOf(car);
    const title = vehicleTitle(car);
    const priceText = money(car.price);
    const miles = milesText(car.mileage);
    const deepLink = smsDeepLink(phone, `INFO ${stock}`);
    const photo = car.images?.[0]?.url || null;
    return {
      stock_number: stock,
      vin: car.vin || "",
      title,
      price: Number(car.price) || 0,
      price_text: priceText,
      mileage: car.mileage ?? null,
      miles_text: miles,
      photo_url: photo,
      sms_deep_link: deepLink,
      qr_code_url: qrCodeUrl(deepLink),
      captions: captionsFor({
        dealerName: dealer.name,
        displayPhone,
        phone,
        title,
        stock,
        priceText,
        miles,
      }),
    };
  });

  return {
    dealership_id: dealer.id,
    dealership_name: dealer.name,
    dealerId: dealer.id,
    dealerName: dealer.name,
    mode,
    phone,
    e164Phone: phone,
    displayPhone,
    display_phone: displayPhone,
    universal: {
      keyword: "VIP",
      sms_deep_link: universalLink,
      qr_code_url: qrCodeUrl(universalLink),
      caption: universalCaption,
    },
    universal_billboard: {
      keyword: "VIP",
      sms_deep_link: universalLink,
      qr_code_url: qrCodeUrl(universalLink),
      caption: universalCaption,
    },
    total_vehicles: vehiclePagination?.total ?? cars.length,
    returned_vehicles: cars.length,
    search,
    pagination: {
      page: vehiclePagination?.page ?? page,
      limit: vehiclePagination?.limit ?? limit,
      total: vehiclePagination?.total ?? cars.length,
      totalPages: vehiclePagination?.totalPages ?? 0,
      hasNext:
        (vehiclePagination?.page ?? page) < (vehiclePagination?.totalPages ?? 0),
      hasPrev: (vehiclePagination?.page ?? page) > 1,
    },
    vehicles: cars,
  };
}

function parseInfoStock(text) {
  const match = String(text || "").trim().match(/^info\s+([A-Za-z0-9-]{2,})[!.]*$/i);
  return match ? match[1].toUpperCase() : "";
}

function isVipText(text) {
  return /^\s*vip[!.]*\s*$/i.test(String(text || ""));
}

async function findVehicle(dealershipId, stock) {
  const direct = await MerchandisingVehicle.findById(stock, dealershipId);
  if (direct && direct.dealershipId === dealershipId) return direct;
  const { vehicles } = await MerchandisingVehicle.listByDealership(dealershipId, {
    page: 1,
    limit: 100,
  });
  const needle = String(stock || "").toUpperCase();
  return (
    (vehicles || []).find(
      (car) =>
        stockOf(car) === needle ||
        (car.vin && car.vin.toUpperCase().endsWith(needle))
    ) || null
  );
}

async function tagLead(leadId, { vehicle = "", source = "" } = {}) {
  if (!leadId) return;
  try {
    await pool.query(
      `UPDATE leads
       SET vehicle = IF(? <> '', ?, vehicle),
           source = IF(source IS NULL OR source = '' OR source = 'SMS', ?, source)
       WHERE id = ?`,
      [vehicle, vehicle, source, leadId]
    );
  } catch (err) {
    console.error("[BILLBOARD] Lead tag failed:", err.message);
  }
}

async function handleBillboardSms({ message, account }) {
  const text = String(message.body || "").trim();
  const dealerName = account.dealershipName || "this dealership";

  if (isVipText(text)) {
    await tagLead(message.lead_id, { source: "Social Billboard VIP" });
    return {
      handled: true,
      kind: "VIP",
      reply:
        `You're in at ${dealerName}. Which vehicle are you looking for, ` +
        `or want me to send our current live deals? Reply STOP to end.`,
    };
  }

  const stock = parseInfoStock(text);
  if (!stock) return null;

  const car = await findVehicle(account.dealershipId, stock);
  if (!car) {
    return {
      handled: true,
      kind: "INFO",
      stock,
      reply:
        `I couldn't find stock ${stock} at ${dealerName} — it may have sold. ` +
        `Tell me a make or model and I'll check what's live.`,
    };
  }

  const title = vehicleTitle(car);
  await tagLead(message.lead_id, {
    vehicle: title,
    source: "Social Billboard INFO",
  });

  if (String(car.status || "").toUpperCase() !== "LIVE") {
    return {
      handled: true,
      kind: "INFO",
      stock,
      reply:
        `${title} (stock ${stockOf(car)}) is no longer available. ` +
        `Want me to check similar live cars? Tell me what you're looking for.`,
    };
  }

  return {
    handled: true,
    kind: "INFO",
    stock,
    reply:
      `${title} — ${money(car.price)}, ${milesText(car.mileage)}. Stock ${stockOf(car)}. ` +
      `Want photos, best price, or to book a visit?`,
  };
}

module.exports = {
  getBillboardKit,
  parseInfoStock,
  isVipText,
  handleBillboardSms,
  smsDeepLink,
  qrCodeUrl,
};
