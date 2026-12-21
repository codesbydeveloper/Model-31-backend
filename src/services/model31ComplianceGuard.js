/**
 * STEP 4 / Step 14: Price safety + OEM disclaimer for AI replies.
 * - Disclaimer on $, written prices (36,200), and monthly ($499/mo)
 * - Stock # / condition tag on price quotes
 * - Never quote below OEM MAP (or floor when MAP missing)
 * - Reply STOP on re-engagement outbound
 * - Voice: floor clamp only, plus "plus tax and dealer fees" (no written add-ons)
 */
const pool = require("../config/database");

const PRICE_RE =
  /\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/g;

/** Brian STEP 4: catch $, written thousands, and monthly payment phrases. */
const HAS_PRICE_QUOTE =
  /\$\s*\d|\b\d{2,3},\d{3}\b|\b\d{3,4}\s*(\/|per|a)\s*mo(nth)?\b/i;

const STOP_LINE = "Reply STOP to opt out.";

function toMoneyNumber(value) {
  const n = Number(String(value ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function formatMoney(amount) {
  const n = Math.round(Number(amount));
  return `$${n.toLocaleString("en-US")}`;
}

function normalizeHay(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isMonthlyPaymentContext(src, matchIndex, matchLength) {
  const after = String(src || "")
    .slice(matchIndex + matchLength, matchIndex + matchLength + 12)
    .toLowerCase();
  return /^(\s*\/\s*mo|\s*per\s*mo|\s*a\s*mo|\s*\/\s*month|\s*per\s*month)/i.test(
    after
  );
}

function extractQuotedPrices(text, { includeMonthly = false } = {}) {
  const out = [];
  const src = String(text || "");
  let match;
  PRICE_RE.lastIndex = 0;
  while ((match = PRICE_RE.exec(src)) !== null) {
    const amount = toMoneyNumber(match[1]);
    if (amount == null) continue;
    // STEP 4: do not MAP-clamp "$499/mo" payment quotes — those are not cash OTD.
    if (
      !includeMonthly &&
      isMonthlyPaymentContext(src, match.index, match[0].length)
    ) {
      continue;
    }
    out.push({
      raw: match[0],
      amount,
      index: match.index,
      length: match[0].length,
    });
  }
  return out;
}

function hasPriceQuote(text) {
  return HAS_PRICE_QUOTE.test(String(text || ""));
}

/** @deprecated use hasPriceQuote — kept for callers */
function hasDollarPrice(text) {
  return hasPriceQuote(text);
}

function effectiveQuoteFloor({ oemMapPrice, floorPrice, minPrice } = {}) {
  const map = toMoneyNumber(oemMapPrice);
  const floor = toMoneyNumber(floorPrice) ?? toMoneyNumber(minPrice);
  if (map != null && floor != null) return Math.max(map, floor);
  if (map != null) return map;
  if (floor != null) return floor;
  return null;
}

function enforceNeverBelowFloor(text, floor) {
  const min = toMoneyNumber(floor);
  if (min == null) {
    return { text: String(text || ""), adjusted: false, pricesRaised: 0 };
  }

  const prices = extractQuotedPrices(text);
  if (!prices.length) {
    return { text: String(text || ""), adjusted: false, pricesRaised: 0 };
  }

  let next = String(text || "");
  let raised = 0;
  for (let i = prices.length - 1; i >= 0; i -= 1) {
    const hit = prices[i];
    if (hit.amount >= min) continue;
    const replacement = formatMoney(min);
    next =
      next.slice(0, hit.index) + replacement + next.slice(hit.index + hit.length);
    raised += 1;
  }

  return {
    text: next,
    adjusted: raised > 0,
    pricesRaised: raised,
    floor: min,
  };
}

function stockConditionTag(vehicle = {}) {
  const stock =
    String(vehicle.stockNumber || vehicle.stock_number || "").trim() ||
    (vehicle.vin ? String(vehicle.vin).slice(-6) : "");
  if (!stock) return "";
  const condition = String(vehicle.condition || "Pre-Owned").trim() || "Pre-Owned";
  return `(Stock #${stock} · ${condition})`;
}

/**
 * Ensure (Stock #… · Pre-Owned) is present before disclaimer when a price is quoted.
 */
function ensureStockAndCondition(text, vehicle) {
  const body = String(text || "").trim();
  const tag = stockConditionTag(vehicle || {});
  if (!body || !tag) {
    return { text: body, stockAppended: false, tag: "" };
  }
  if (!hasPriceQuote(body)) {
    return { text: body, stockAppended: false, tag };
  }
  if (body.includes(tag) || /stock\s*#/i.test(body)) {
    return { text: body, stockAppended: false, tag };
  }
  return {
    text: `${body} ${tag}`,
    stockAppended: true,
    tag,
  };
}

function appendOemDisclaimer(text, disclaimer) {
  const body = String(text || "").trim();
  const note = String(disclaimer || "").trim();
  if (!body || !note) {
    return { text: body, disclaimerAppended: false };
  }
  if (!hasPriceQuote(body)) {
    return { text: body, disclaimerAppended: false };
  }
  if (body.toLowerCase().includes(note.toLowerCase().slice(0, Math.min(40, note.length)))) {
    return { text: body, disclaimerAppended: false };
  }
  return {
    text: `${body}\n\n${note}`,
    disclaimerAppended: true,
  };
}

function appendStopOptOut(text, { isReengagement = false } = {}) {
  const body = String(text || "").trim();
  if (!body || !isReengagement) {
    return { text: body, stopAppended: false };
  }
  if (/reply\s+stop/i.test(body)) {
    return { text: body, stopAppended: false };
  }
  return {
    text: `${body} ${STOP_LINE}`,
    stopAppended: true,
  };
}

/** Voice: say "plus tax and dealer fees" after the first cash price, once. */
function ensureSpokenFees(text) {
  const body = String(text || "").trim();
  if (!body || /\btax\b/i.test(body)) return { text: body, feesAdded: false };
  const first = extractQuotedPrices(body)[0];
  if (!first) return { text: body, feesAdded: false };
  const end = first.index + first.length;
  return {
    text: `${body.slice(0, end)} plus tax and dealer fees${body.slice(end)}`,
    feesAdded: true,
  };
}

async function loadOemDisclaimer(dealershipId) {
  if (!dealershipId) return "";
  const [rows] = await pool.query(
    `SELECT oem_legal_disclaimer
     FROM dealership_settings
     WHERE dealership_id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return String(rows[0]?.oem_legal_disclaimer || "").trim();
}

async function loadLiveInventory(dealershipId) {
  if (!dealershipId) return [];
  const [rows] = await pool.query(
    `SELECT id, year, make, model, trim, vin, stock_number, vehicle, price, min_price, oem_map_price
     FROM merchandising_vehicles
     WHERE dealership_id = ?
       AND status = 'LIVE'
     ORDER BY updated_at DESC
     LIMIT 80`,
    [dealershipId]
  );
  return rows || [];
}

function scoreVehicleMatch(row, hay) {
  if (!hay) return 0;
  let score = 0;
  const vin = normalizeHay(row.vin);
  const stock = normalizeHay(row.stock_number);
  if (vin && hay.includes(vin)) score += 100;
  if (stock && hay.includes(stock)) score += 80;
  const bits = [row.year, row.make, row.model, row.trim, row.vehicle]
    .map(normalizeHay)
    .filter(Boolean);
  for (const bit of bits) {
    if (bit.length >= 3 && hay.includes(bit)) score += bit.length >= 8 ? 12 : 6;
  }
  return score;
}

function rowMoney(value) {
  return toMoneyNumber(value);
}

function mapVehicleRow(best) {
  if (!best) return null;
  return {
    oemMapPrice: rowMoney(best.oem_map_price),
    floorPrice: rowMoney(best.min_price),
    askingPrice: rowMoney(best.price),
    vehicle:
      best.vehicle ||
      [best.year, best.make, best.model, best.trim].filter(Boolean).join(" "),
    vin: best.vin || "",
    stockNumber: best.stock_number || "",
    stock_number: best.stock_number || "",
    condition: best.condition || "Pre-Owned",
  };
}

function pickVehicleContext(rows, { leadVehicle = "", customerText = "", replyText = "", hint = null } = {}) {
  if (hint && (hint.oemMapPrice || hint.floorPrice || hint.minPrice || hint.oem_map_price || hint.stockNumber || hint.stock_number || hint.vin)) {
    return {
      oemMapPrice: hint.oemMapPrice ?? hint.oem_map_price ?? null,
      floorPrice: hint.floorPrice ?? hint.minPrice ?? hint.min_price ?? null,
      vehicle: hint.vehicle || hint.name || "",
      vin: hint.vin || "",
      stockNumber: hint.stockNumber || hint.stock_number || "",
      stock_number: hint.stockNumber || hint.stock_number || "",
      condition: hint.condition || "Pre-Owned",
    };
  }
  if (!rows.length) return null;
  const hay = normalizeHay(`${leadVehicle} ${customerText} ${replyText}`);
  let best = null;
  let bestScore = 0;
  for (const row of rows) {
    const score = scoreVehicleMatch(row, hay);
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  if (!best || bestScore < 6) {
    const priced = rows.filter(
      (row) => toMoneyNumber(row.oem_map_price) || toMoneyNumber(row.min_price) || toMoneyNumber(row.price)
    );
    if (priced.length === 1) best = priced[0];
    else if (rows.length === 1) best = rows[0];
    else return null;
  }
  return mapVehicleRow(best);
}

/**
 * Ensure any car-sized $ price in the reply belongs to the pinned car
 * (clamped between [floor, asking]). Leaves small discount mentions like $500 untouched.
 */
function enforcePinnedCarPrice(text, vehicle) {
  const src = String(text || "");
  if (!vehicle) return { text: src, adjusted: false };
  const asking = toMoneyNumber(vehicle.askingPrice ?? vehicle.price);
  const floor = effectiveQuoteFloor(vehicle);
  if (asking == null && floor == null) return { text: src, adjusted: false };

  let adjusted = false;
  const updated = src.replace(/\$\s?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,7})(?:\.\d{1,2})?/g, (full, rawNum) => {
    const val = Number(String(rawNum).replace(/,/g, ""));
    if (!Number.isFinite(val) || val < 2000) return full;
    if (asking != null && val > asking) {
      adjusted = true;
      return formatMoney(asking);
    }
    if (floor != null && val < floor) {
      adjusted = true;
      return formatMoney(floor);
    }
    return full;
  });
  return { text: updated, adjusted };
}

async function resolvePinnedVehicleId(leadId) {
  if (!leadId) return "";
  try {
    const [rows] = await pool.query(
      `SELECT pinned_vehicle_id
       FROM leads
       WHERE id = ?
         AND pinned_vehicle_id IS NOT NULL
         AND pinned_vehicle_at >= UTC_TIMESTAMP() - INTERVAL 48 HOUR
       LIMIT 1`,
      [leadId]
    );
    return String(rows[0]?.pinned_vehicle_id || "").trim();
  } catch {
    return "";
  }
}

async function resolveLeadVehicle(leadId) {
  if (!leadId) return "";
  try {
    const [pins] = await pool.query(
      `SELECT pinned_vehicle_label
       FROM leads
       WHERE id = ?
         AND pinned_vehicle_label IS NOT NULL
         AND pinned_vehicle_at >= UTC_TIMESTAMP() - INTERVAL 48 HOUR
       LIMIT 1`,
      [leadId]
    );
    const pinned = String(pins[0]?.pinned_vehicle_label || "").trim();
    if (pinned) return pinned;
  } catch (err) {
    console.error("[COMPLIANCE] pinned vehicle load failed:", err.message);
  }
  const [rows] = await pool.query(
    `SELECT vehicle FROM leads WHERE id = ? LIMIT 1`,
    [leadId]
  );
  return String(rows[0]?.vehicle || "").trim();
}

/**
 * Main entry: harden an AI reply before send.
 */
async function guardAiReply({
  dealershipId,
  text,
  leadId = null,
  customerText = "",
  vehicleHint = null,
  skipDisclaimer = false,
  isReengagement = false,
  channel = "sms",
} = {}) {
  const isVoice = String(channel || "").toLowerCase() === "voice";
  const original = String(text || "").trim();
  if (!original) {
    return {
      text: "",
      adjusted: false,
      disclaimerAppended: false,
      stockAppended: false,
      stopAppended: false,
      floor: null,
      vehicle: null,
    };
  }

  const [disclaimer, inventory, leadVehicle, pinnedVehicleId] = await Promise.all([
    skipDisclaimer || isVoice ? Promise.resolve("") : loadOemDisclaimer(dealershipId),
    loadLiveInventory(dealershipId),
    resolveLeadVehicle(leadId),
    resolvePinnedVehicleId(leadId),
  ]);

  const pinnedRow = pinnedVehicleId
    ? inventory.find((r) => String(r.id) === pinnedVehicleId) || null
    : null;
  const vehicle = pinnedRow
    ? mapVehicleRow(pinnedRow)
    : pickVehicleContext(inventory, {
        leadVehicle,
        customerText,
        replyText: original,
        hint: vehicleHint,
      });
  const floor = effectiveQuoteFloor(vehicle || {});

  const pinnedChecked = pinnedRow ? enforcePinnedCarPrice(original, vehicle) : { text: original, adjusted: false };
  const priced = enforceNeverBelowFloor(pinnedChecked.text, floor);
  priced.adjusted = Boolean(priced.adjusted || pinnedChecked.adjusted);

  if (isVoice) {
    const spoken = ensureSpokenFees(priced.text);
    return {
      text: spoken.text,
      adjusted: priced.adjusted,
      pricesRaised: priced.pricesRaised || 0,
      disclaimerAppended: false,
      stockAppended: false,
      stopAppended: false,
      feesAdded: spoken.feesAdded,
      floor,
      vehicle,
      disclaimer: "",
      hasPriceQuote: hasPriceQuote(spoken.text),
    };
  }

  const withStock = ensureStockAndCondition(priced.text, vehicle);
  const withDisclaimer = appendOemDisclaimer(withStock.text, disclaimer);
  const withStop = appendStopOptOut(withDisclaimer.text, { isReengagement });

  return {
    text: withStop.text,
    adjusted: priced.adjusted,
    pricesRaised: priced.pricesRaised || 0,
    disclaimerAppended: withDisclaimer.disclaimerAppended,
    stockAppended: withStock.stockAppended,
    stopAppended: withStop.stopAppended,
    floor,
    vehicle,
    disclaimer: disclaimer || "",
    hasPriceQuote: hasPriceQuote(withStop.text),
  };
}

module.exports = {
  PRICE_RE,
  HAS_PRICE_QUOTE,
  STOP_LINE,
  toMoneyNumber,
  formatMoney,
  extractQuotedPrices,
  hasPriceQuote,
  hasDollarPrice,
  effectiveQuoteFloor,
  enforceNeverBelowFloor,
  enforcePinnedCarPrice,
  ensureStockAndCondition,
  appendOemDisclaimer,
  appendStopOptOut,
  ensureSpokenFees,
  stockConditionTag,
  loadOemDisclaimer,
  loadLiveInventory,
  pickVehicleContext,
  guardAiReply,
};
