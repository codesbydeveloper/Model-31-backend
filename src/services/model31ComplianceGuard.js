/**
 * Step 14: Price safety + OEM disclaimer for AI replies.
 * - Never quote below OEM MAP (or floor_price when MAP missing)
 * - If the reply contains `$`, append the dealership OEM legal disclaimer
 */
const pool = require("../config/database");

const PRICE_RE =
  /\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/g;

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

function extractQuotedPrices(text) {
  const out = [];
  const src = String(text || "");
  let match;
  PRICE_RE.lastIndex = 0;
  while ((match = PRICE_RE.exec(src)) !== null) {
    const amount = toMoneyNumber(match[1]);
    if (amount != null) {
      out.push({
        raw: match[0],
        amount,
        index: match.index,
        length: match[0].length,
      });
    }
  }
  return out;
}

function hasDollarPrice(text) {
  return extractQuotedPrices(text).length > 0 || /\$\s*\d/.test(String(text || ""));
}

/**
 * Effective quote floor: never below MAP; also never below floor_price.
 */
function effectiveQuoteFloor({ oemMapPrice, floorPrice, minPrice } = {}) {
  const map = toMoneyNumber(oemMapPrice);
  const floor = toMoneyNumber(floorPrice) ?? toMoneyNumber(minPrice);
  if (map != null && floor != null) return Math.max(map, floor);
  if (map != null) return map;
  if (floor != null) return floor;
  return null;
}

/**
 * Raise any $-prices in the reply that are below the floor up to the floor.
 */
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
  // Replace from the end so indexes stay valid.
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

function appendOemDisclaimer(text, disclaimer) {
  const body = String(text || "").trim();
  const note = String(disclaimer || "").trim();
  if (!body || !note) {
    return { text: body, disclaimerAppended: false };
  }
  if (!hasDollarPrice(body)) {
    return { text: body, disclaimerAppended: false };
  }
  // Already present
  if (body.toLowerCase().includes(note.toLowerCase().slice(0, Math.min(40, note.length)))) {
    return { text: body, disclaimerAppended: false };
  }
  return {
    text: `${body}\n\n${note}`,
    disclaimerAppended: true,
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
    `SELECT year, make, model, trim, vin, stock_number, vehicle, price, min_price, oem_map_price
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

function pickVehicleContext(rows, { leadVehicle = "", customerText = "", hint = null } = {}) {
  if (hint && (hint.oemMapPrice || hint.floorPrice || hint.minPrice || hint.oem_map_price)) {
    return {
      oemMapPrice: hint.oemMapPrice ?? hint.oem_map_price ?? null,
      floorPrice: hint.floorPrice ?? hint.minPrice ?? hint.min_price ?? null,
      vehicle: hint.vehicle || hint.name || "",
    };
  }
  if (!rows.length) return null;
  const hay = normalizeHay(`${leadVehicle} ${customerText}`);
  let best = null;
  let bestScore = 0;
  for (const row of rows) {
    const score = scoreVehicleMatch(row, hay);
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  // If we can't match, and only one LIVE car has MAP/floor, use that.
  if (!best || bestScore < 6) {
    const priced = rows.filter(
      (row) => toMoneyNumber(row.oem_map_price) || toMoneyNumber(row.min_price)
    );
    if (priced.length === 1) best = priced[0];
    else return null;
  }
  return {
    oemMapPrice: rowMoney(best.oem_map_price),
    floorPrice: rowMoney(best.min_price),
    askingPrice: rowMoney(best.price),
    vehicle:
      best.vehicle ||
      [best.year, best.make, best.model, best.trim].filter(Boolean).join(" "),
    vin: best.vin || "",
  };
}

function rowMoney(value) {
  return toMoneyNumber(value);
}

async function resolveLeadVehicle(leadId) {
  if (!leadId) return "";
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
} = {}) {
  const original = String(text || "").trim();
  if (!original) {
    return {
      text: "",
      adjusted: false,
      disclaimerAppended: false,
      floor: null,
      vehicle: null,
    };
  }

  const [disclaimer, inventory, leadVehicle] = await Promise.all([
    skipDisclaimer ? Promise.resolve("") : loadOemDisclaimer(dealershipId),
    loadLiveInventory(dealershipId),
    resolveLeadVehicle(leadId),
  ]);

  const vehicle = pickVehicleContext(inventory, {
    leadVehicle,
    customerText,
    hint: vehicleHint,
  });
  const floor = effectiveQuoteFloor(vehicle || {});

  const priced = enforceNeverBelowFloor(original, floor);
  const withDisclaimer = appendOemDisclaimer(priced.text, disclaimer);

  return {
    text: withDisclaimer.text,
    adjusted: priced.adjusted,
    pricesRaised: priced.pricesRaised || 0,
    disclaimerAppended: withDisclaimer.disclaimerAppended,
    floor,
    vehicle,
    disclaimer: disclaimer || "",
  };
}

module.exports = {
  PRICE_RE,
  toMoneyNumber,
  formatMoney,
  extractQuotedPrices,
  hasDollarPrice,
  effectiveQuoteFloor,
  enforceNeverBelowFloor,
  appendOemDisclaimer,
  loadOemDisclaimer,
  loadLiveInventory,
  pickVehicleContext,
  guardAiReply,
};
