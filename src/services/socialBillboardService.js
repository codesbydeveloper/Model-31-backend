const pool = require("../config/database");
const AppError = require("../utils/AppError");
const MerchandisingVehicle = require("../models/MerchandisingVehicle");
const { normalizePhone, formatDisplayPhone } = require("../utils/smsPhone");
const { parseAlertPhones } = require("./smsSoldCommandService");
const {
  DEALER_CODE,
  normalizeRepCode,
  backfillMissingRepCodes,
} = require("./billboardRepCodeService");
const {
  buildFriendlySmsText,
  buildLegacySmsText,
} = require("./friendlySmsTextService");
const { rememberRepClick } = require("./repClickAttributionService");

function smsDeepLink(phone, body) {
  if (!phone) return "";
  // Friendly body is URL-encoded into the sms: deep link.
  return `sms:${phone}?&body=${encodeURIComponent(body)}`;
}

function qrCodeUrl(deepLink) {
  if (!deepLink) return "";
  return `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(deepLink)}`;
}

/** Public origin for /r/ bio links and stamped-post image URLs. */
function publicBaseUrl() {
  const explicit = String(
    process.env.PUBLIC_BASE_URL || process.env.BACKEND_PUBLIC_URL || ""
  ).trim();
  if (explicit) return explicit.replace(/\/$/, "");
  const webhook = String(process.env.SMS_PUBLIC_WEBHOOK_URL || "").trim();
  if (webhook) {
    try {
      return new URL(webhook).origin;
    } catch {
      // fall through
    }
  }
  return `http://localhost:${process.env.PORT || 5000}`;
}

function bioLinkFor({ dealerId, repCode, stock = "" }) {
  if (!dealerId) return "";
  const code = normalizeRepCode(repCode) || DEALER_CODE;
  const base = `${publicBaseUrl()}/r/${encodeURIComponent(dealerId)}/${encodeURIComponent(code)}`;
  const stockNo = String(stock || "").trim();
  return stockNo ? `${base}?stock=${encodeURIComponent(stockNo)}` : base;
}

function stampedPostUrl({ dealerId, stock, repCode, format }) {
  if (!dealerId || !stock) return "";
  const code = normalizeRepCode(repCode) || DEALER_CODE;
  return (
    `${publicBaseUrl()}/api/dealership/${encodeURIComponent(dealerId)}` +
    `/stamped-post/${encodeURIComponent(stock)}` +
    `?repId=${encodeURIComponent(code)}&format=${encodeURIComponent(format)}`
  );
}

/** Step 2: prefer friendly text; legacy helper kept for older posts. */
function codeSmsBody(code, stock = "", car = null) {
  return buildFriendlySmsText({ repCode: code, stock, car });
}

function buildCodeLink({
  phone,
  code,
  stock = "",
  car = null,
  name = "",
  salespersonId = null,
  isActive = true,
  dealerId = "",
}) {
  const normalized = normalizeRepCode(code) || DEALER_CODE;
  const body = codeSmsBody(normalized, stock, car);
  const smsLink = smsDeepLink(phone, body);
  const stockNo = stockOf(stock || car || "") || String(stock || "").trim();
  const link = {
    code: normalized,
    name: name || (normalized === DEALER_CODE ? "Dealership" : normalized),
    salespersonId: salespersonId || null,
    isActive: normalized === DEALER_CODE ? true : Boolean(isActive),
    phone: phone || "",
    sms_body: body,
    sms_deep_link: smsLink,
    sms_link: smsLink,
    qr_code_url: qrCodeUrl(smsLink),
    // Step 9: Billboard share fields
    bioText: body,
    bioLink: bioLinkFor({ dealerId, repCode: normalized, stock: stockNo }),
  };
  if (dealerId && stockNo) {
    link.squareImageUrl = stampedPostUrl({
      dealerId,
      stock: stockNo,
      repCode: normalized,
      format: "square",
    });
    link.storyImageUrl = stampedPostUrl({
      dealerId,
      stock: stockNo,
      repCode: normalized,
      format: "story",
    });
  }
  return link;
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
  if (car == null || car === "") return "";
  if (typeof car === "string" || typeof car === "number") {
    return String(car).trim().toUpperCase();
  }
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

async function listDealershipReps(dealerId) {
  await backfillMissingRepCodes(dealerId);
  const [rows] = await pool.query(
    `SELECT id, name, rep_code, is_active, status
     FROM users
     WHERE dealership_id = ?
       AND role = 'Salesperson'
       AND rep_code IS NOT NULL
       AND rep_code <> ''
     ORDER BY rep_code ASC`,
    [dealerId]
  );
  return rows;
}

/**
 * Step 3: DEALER + every salesperson get code, SMS link, and QR.
 * Phone always comes from carrier setup (Rule J).
 */
async function getRepLinkKit(dealerId) {
  if (!dealerId) throw new AppError("Dealership is required", 400);
  const dealer = await loadDealer(dealerId);
  if (!dealer) throw new AppError("Dealership not found", 404);
  const { phone, mode } = resolvePhoneMode(dealer);
  const displayPhone = phone ? formatDisplayPhone(phone) : "";
  const dealerLink = buildCodeLink({
    phone,
    code: DEALER_CODE,
    name: dealer.name || "Dealership",
    dealerId,
  });
  const reps = (await listDealershipReps(dealerId)).map((row) =>
    buildCodeLink({
      phone,
      code: row.rep_code,
      name: row.name,
      salespersonId: row.id,
      isActive: Boolean(Number(row.is_active)),
      dealerId,
    })
  );
  return {
    dealership_id: dealer.id,
    dealership_name: dealer.name,
    mode,
    phone,
    display_phone: displayPhone,
    dealer: dealerLink,
    reps,
  };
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
  const tracking = await getRepLinkKit(dealerId);
  const requestedCode =
    normalizeRepCode(query.repCode || query.rep_code || query.code) || DEALER_CODE;
  const activeTracking =
    requestedCode === DEALER_CODE
      ? tracking.dealer
      : tracking.reps.find((r) => r.code === requestedCode) || tracking.dealer;

  const universalBody = codeSmsBody(activeTracking.code);
  const universalLink = smsDeepLink(phone, universalBody);
  const universalCaption = phone
    ? `Shopping for your next car at ${dealer.name}? Text ${universalBody} to ${captionPhone(phone, displayPhone)} for live deals, photos & availability.`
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
    const body = codeSmsBody(activeTracking.code, stock, car);
    const deepLink = smsDeepLink(phone, body);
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
      source_code: activeTracking.code,
      sms_body: body,
      sms_deep_link: deepLink,
      qr_code_url: qrCodeUrl(deepLink),
      // Step 9
      bioLink: bioLinkFor({
        dealerId: dealer.id,
        repCode: activeTracking.code,
        stock,
      }),
      bioText: body,
      squareImageUrl: stampedPostUrl({
        dealerId: dealer.id,
        stock,
        repCode: activeTracking.code,
        format: "square",
      }),
      storyImageUrl: stampedPostUrl({
        dealerId: dealer.id,
        stock,
        repCode: activeTracking.code,
        format: "story",
      }),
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

  const universalBioLink = bioLinkFor({
    dealerId: dealer.id,
    repCode: activeTracking.code,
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
    // Step 3: DEALER + every rep link/QR (phone from carrier setup).
    dealer_code: tracking.dealer,
    reps: tracking.reps,
    tracking: {
      active_code: activeTracking.code,
      dealer: tracking.dealer,
      reps: tracking.reps,
    },
    // Step 9: top-level bio for the active rep / DEALER code (no stock).
    bioLink: universalBioLink,
    bioText: universalBody,
    universal: {
      keyword: activeTracking.code,
      sms_body: universalBody,
      sms_deep_link: universalLink,
      qr_code_url: qrCodeUrl(universalLink),
      caption: universalCaption,
      bioLink: universalBioLink,
      bioText: universalBody,
    },
    universal_billboard: {
      keyword: activeTracking.code,
      sms_body: universalBody,
      sms_deep_link: universalLink,
      qr_code_url: qrCodeUrl(universalLink),
      caption: universalCaption,
      bioLink: universalBioLink,
      bioText: universalBody,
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

/**
 * Step 3: pull stock from friendly or legacy SMS bodies.
 * - Stock #A1023
 * - INFO A1023 / INFO A1023 Code: REP_01
 */
function extractStockFromText(text) {
  const raw = String(text || "");
  if (!raw.trim()) return "";

  // Friendly: "Stock #A1023"
  const stockHash = raw.match(/\bstock\s*#\s*([A-Za-z0-9-]{2,})\b/i);
  if (stockHash) return stockHash[1].toUpperCase();

  // Legacy: "INFO A1023" (with or without Code: / [Ref:])
  const info = raw.match(/\binfo\s+([A-Za-z0-9-]{2,})\b/i);
  if (info) return info[1].toUpperCase();

  return "";
}

function parseInfoStock(text) {
  // Keep old exact-line INFO behavior, plus Stock # from friendly text.
  const trimmed = String(text || "").trim();
  const legacy = trimmed.match(
    /^info\s+([A-Za-z0-9-]{2,})(?:\s+code\s*:?\s*[A-Za-z0-9_-]+)?[!.]*$/i
  );
  if (legacy) return legacy[1].toUpperCase();
  return extractStockFromText(trimmed);
}

function isVipText(text) {
  // Allow "VIP", "VIP Code: REP_01", "VIP [Ref: REP_01]"
  return /^\s*vip(?:\s+(?:code|ref)\s*:?\s*[A-Za-z0-9_-]+|\s*\[\s*ref\s*:\s*[A-Za-z0-9_-]+\s*\])?[!.]*\s*$/i.test(
    String(text || "")
  );
}

function isFriendlyBillboardText(text) {
  const raw = String(text || "");
  return /\[\s*ref\s*:/i.test(raw) || /\bref\s*:/i.test(raw) || /\bstock\s*#/i.test(raw);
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

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function findRepByCode(dealerId, repCode) {
  const code = normalizeRepCode(repCode);
  if (!code || code === DEALER_CODE) return null;
  const [rows] = await pool.query(
    `SELECT id, name, rep_code, is_active
     FROM users
     WHERE dealership_id = ?
       AND role = 'Salesperson'
       AND UPPER(rep_code) = ?
     LIMIT 1`,
    [dealerId, code]
  );
  return rows[0] || null;
}

/**
 * Step 4: public bio handoff HTML for Instagram/TikTok in-app browsers.
 * GET /r/:dealerId/:repCode?stock=A1023
 */
async function buildBioHandoffPage(dealerId, repCode, stockQuery = "") {
  const dealer = await loadDealer(dealerId);
  if (!dealer) {
    const err = new AppError("Dealership not found", 404);
    throw err;
  }

  const cleanCode = normalizeRepCode(repCode) || DEALER_CODE;
  const { phone } = resolvePhoneMode(dealer);
  const repRecord = await findRepByCode(dealer.id, cleanCode);
  const repLabel =
    (repRecord && repRecord.name) ||
    (cleanCode === DEALER_CODE ? dealer.name || "Our Team" : cleanCode);

  let activeStock = String(stockQuery || "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
  let car = null;
  if (activeStock) {
    car = await findVehicle(dealer.id, activeStock);
    // Step 8 foreshadow: sold / missing stock → general no-car text.
    if (!car || String(car.status || "").toUpperCase() === "SOLD") {
      activeStock = "";
      car = null;
    }
  }

  const bodyText = buildFriendlySmsText({
    repCode: cleanCode,
    stock: activeStock || "",
    car,
  });
  const smsUri = phone ? smsDeepLink(phone, bodyText) : "";
  const safeSmsHref = escapeHtml(smsUri);
  const safeRepLabel = escapeHtml(repLabel);

  // Checklist #2: bio load → last_rep_click:{dealerId}:{stock}=REP_XX (15m TTL)
  // so credit still lands if buyer deletes [Ref: …] before sending.
  let repClick = null;
  if (activeStock && cleanCode && cleanCode !== DEALER_CODE) {
    try {
      repClick = await rememberRepClick({
        dealerId: dealer.id,
        repCode: cleanCode,
        stock: activeStock,
      });
    } catch (err) {
      console.error("[BIO] last_rep_click store failed:", err.message);
    }
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Text ${safeRepLabel}</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f172a; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 24px; }
  .card { max-width: 380px; width: 100%; background: #1e293b; border-radius: 16px; padding: 28px 24px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
  h1 { font-size: 20px; margin: 0 0 10px; }
  p { font-size: 14px; color: #cbd5e1; margin: 0; line-height: 1.5; }
  .btn { display: block; width: 100%; box-sizing: border-box; padding: 15px 20px; background: #22c55e; color: #052e16; font-weight: 700; font-size: 16px; text-decoration: none; border-radius: 12px; margin-top: 20px; }
</style>
</head>
<body>
<div class="card">
  <h1>Opening Messages…</h1>
  <p>Tap below if your text message to ${safeRepLabel} doesn't open automatically.</p>
  ${
    smsUri
      ? `<a class="btn" href="${safeSmsHref}">Tap to Text ${safeRepLabel}</a>`
      : `<p style="margin-top:20px;color:#f87171;">Texting is not set up for this dealership yet.</p>`
  }
</div>
${
  smsUri
    ? `<script>setTimeout(function () { window.location.href = ${JSON.stringify(smsUri)}; }, 150);</script>`
    : ""
}
</body>
</html>`;

  return {
    html,
    smsUri,
    bodyText,
    phone,
    repCode: cleanCode,
    repLabel,
    stock: activeStock || null,
    repClick,
  };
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

  const stock = extractStockFromText(text) || parseInfoStock(text);
  if (!stock) {
    // Friendly bio text with [Ref:] but no stock — still mark source; AI can continue.
    if (isFriendlyBillboardText(text)) {
      await tagLead(message.lead_id, { source: "Social Billboard" });
      return null;
    }
    return null;
  }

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
    source: isFriendlyBillboardText(text)
      ? "Social Billboard"
      : "Social Billboard INFO",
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
  getRepLinkKit,
  buildCodeLink,
  codeSmsBody,
  buildFriendlySmsText,
  buildLegacySmsText,
  parseInfoStock,
  extractStockFromText,
  isVipText,
  isFriendlyBillboardText,
  handleBillboardSms,
  buildBioHandoffPage,
  smsDeepLink,
  qrCodeUrl,
  loadDealer,
  resolvePhoneMode,
  findVehicle,
  vehicleTitle,
  money,
  stockOf,
};
