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

const TRADE_KW_RE =
  /trade[\s-]?in|your trade|the trade|trade value|apprais|(?:is|be|it'?s) worth|worth (?:about|around|roughly|up to|maybe)|intercambio|tasaci|aval[uú]o|vale (?:unos|como|alrededor)/g;
const DOWN_KW_RE =
  /down payment|put down|money down|cash down|deposit|upfront|up front|due at signing|enganche|pago inicial|inicial de/g;
const MONTHLY_KW_RE =
  /monthly|per month|a month|payments?\b|al mes|mensual|cuota/g;
const SALE_KW_RE =
  /price|priced|asking|otd|out[\s-]the[\s-]door|sale\b|sell|selling|listed|precio|cuesta/g;
const TRADE_AFTER_RE =
  /^\s*(?:(?:for|on|toward|towards|as)\s+(?:your|the|a)\s+(?:[a-z0-9-]+\s+){0,3}trade\b|(?:in\s+)?trade[\s-]?in\s+(?:value|credit|allowance)|(?:por|para|en)\s+(?:su|tu)\s+(?:intercambio|carro|auto|veh[ií]culo|camioneta))/i;
const DOWN_AFTER_RE =
  /^\s*(?:down\b|due at signing|upfront|up front|as (?:a |your )?down|de enganche|de inicial)/i;

function lastKeywordIndex(hay, re) {
  re.lastIndex = 0;
  let last = -1;
  let m;
  while ((m = re.exec(hay)) !== null) last = m.index;
  return last;
}

function priceClause(src, matchIndex, matchLength) {
  const before = String(src || "").slice(Math.max(0, matchIndex - 80), matchIndex);
  const cut = Math.max(
    before.lastIndexOf(". "),
    before.lastIndexOf("! "),
    before.lastIndexOf("? "),
    before.lastIndexOf("\n")
  );
  const clauseBefore = (cut >= 0 ? before.slice(cut + 1) : before).toLowerCase();
  const after = String(src || "")
    .slice(matchIndex + matchLength, matchIndex + matchLength + 40)
    .toLowerCase();
  return { clauseBefore, after };
}

/**
 * Classifies a $ amount that is NOT a vehicle sale price:
 * "trade" (trade-in value), "down" (down payment) or "monthly" (payment).
 * Returns null when the amount reads as a vehicle sale price.
 */
function nonSalePriceKind(src, matchIndex, matchLength) {
  if (isMonthlyPaymentContext(src, matchIndex, matchLength)) return "monthly";
  const { clauseBefore, after } = priceClause(src, matchIndex, matchLength);
  if (TRADE_AFTER_RE.test(after)) return "trade";
  if (DOWN_AFTER_RE.test(after)) return "down";

  const sale = lastKeywordIndex(clauseBefore, SALE_KW_RE);
  const kinds = [
    ["trade", lastKeywordIndex(clauseBefore, TRADE_KW_RE)],
    ["down", lastKeywordIndex(clauseBefore, DOWN_KW_RE)],
    ["monthly", lastKeywordIndex(clauseBefore, MONTHLY_KW_RE)],
  ].sort((a, b) => b[1] - a[1]);
  const [kind, idx] = kinds[0];
  if (idx >= 0 && idx > sale) return kind;
  return null;
}

function extractQuotedPrices(text, { includeMonthly = false, includeNonSale = false } = {}) {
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
    // Only vehicle sale prices are clamped; trade-in, down payment and
    // monthly payment amounts are never rewritten to the floor.
    if (!includeNonSale && nonSalePriceKind(src, match.index, match[0].length)) {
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
  if (/reply\s+stop\s+to\s+opt\s+out/i.test(body)) {
    return { text: body, stopAppended: false };
  }
  // If the draft ended with a partial "Reply STOP" without "to opt out", normalize it.
  if (/\breply\s+stop\.?$/i.test(body)) {
    return {
      text: body.replace(/\breply\s+stop\.?$/i, STOP_LINE),
      stopAppended: true,
    };
  }
  return {
    text: `${body} ${STOP_LINE}`,
    stopAppended: true,
  };
}

/** Voice: say "plus tax and dealer fees" after the first cash price, once. */
function ensureSpokenFees(text) {
  const body = String(text || "").trim();
  if (!body || /\btax\b|impuestos/i.test(body)) return { text: body, feesAdded: false };
  const first = extractQuotedPrices(body)[0];
  if (!first) return { text: body, feesAdded: false };
  const end = first.index + first.length;
  const spanish = /[ñáéíóú¿¡]|\b(el|la|los|las|tiene|est[aá]|cuesta|precio|usted|tenemos|con|en)\b/i.test(body) &&
    !/\b(the|is|has|with|at|we|you)\b/i.test(body);
  const fees = spanish ? ", más impuestos y cargos del dealer" : " plus tax and dealer fees";
  return {
    text: `${body.slice(0, end)}${fees}${body.slice(end)}`,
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
    `SELECT *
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

const { specFacts, enforceSpecFacts, asksSpec, specAnswer, specKeys, textSpecConfirm, SPEC_CONFIRM_EN, SPEC_CONFIRM_ES } = require("./vehicleSpecs");

/** Carfax, title and warranty values stored on a vehicle row, when the inventory carries them. */
function historyFacts(row) {
  const pick = (...keys) => {
    for (const k of keys) {
      const v = String(row?.[k] ?? "").trim();
      if (v) return v;
    }
    return "";
  };
  return {
    carfax: pick("carfax", "carfax_report", "carfaxReport", "vehicle_history", "vehicleHistory"),
    title: pick("title_status", "titleStatus"),
    warranty: pick("warranty", "warranty_info", "warrantyInfo"),
  };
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
    history: historyFacts(best),
    specFacts: specFacts(best),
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
      history: historyFacts(hint),
      specFacts: specFacts(rows.find((r) =>
        (hint.id && String(r.id) === String(hint.id)) ||
        ((hint.stockNumber || hint.stock_number) && String(r.stock_number) === String(hint.stockNumber || hint.stock_number))
      ) || hint),
    };
  }
  if (!rows.length) return null;
  const replyHay = normalizeHay(replyText);
  if (replyHay) {
    let replyBest = null;
    let replyScore = 0;
    for (const row of rows) {
      const score = scoreVehicleMatch(row, replyHay);
      if (score > replyScore) {
        replyBest = row;
        replyScore = score;
      }
    }
    if (replyBest && replyScore >= 6) return mapVehicleRow(replyBest);
  }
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
  const updated = src.replace(/\$\s?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,7})(?:\.\d{1,2})?/g, (full, rawNum, offset) => {
    const val = Number(String(rawNum).replace(/,/g, ""));
    if (!Number.isFinite(val) || val < 2000) return full;
    if (nonSalePriceKind(src, offset, full.length)) return full;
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

function modelPattern(model) {
  const base = String(model || "").trim().split(/\s+/)[0];
  if (!base || base.length < 2) return null;
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[- ]?");
  return new RegExp(`\\b${esc}\\b`, "gi");
}

/**
 * When a reply names several cars (or a car other than the current one), each price belongs
 * to the car named just before it. Returns null when the single-car rules apply.
 */
function perCarPrices(text, inventory, currentId) {
  const src = String(text || "");
  const mentions = [];
  const seen = new Set();
  for (const row of inventory) {
    const key = String(row.model || "").toLowerCase().split(/\s+/)[0];
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const re = modelPattern(row.model);
    if (!re) continue;
    const same = inventory.filter((r) => String(r.model || "").toLowerCase().split(/\s+/)[0] === key);
    for (const m of src.matchAll(re)) {
      const near = src.slice(Math.max(0, m.index - 25), m.index + m[0].length + 15).toLowerCase();
      const car =
        same.find((r) => near.includes(String(r.year)) && r.trim && near.includes(String(r.trim).toLowerCase())) ||
        same.find((r) => near.includes(String(r.year))) ||
        same.find((r) => String(r.id) === String(currentId || "")) ||
        same[0];
      mentions.push({ at: m.index, car });
    }
  }
  if (!mentions.length) return null;
  mentions.sort((a, b) => a.at - b.at);
  const ids = new Set(mentions.map((m) => String(m.car.id)));
  if (ids.size < 2 && (!currentId || ids.has(String(currentId)))) return null;
  const prices = extractQuotedPrices(src);
  if (!prices.length) return null;
  return prices.map((p) => {
    const before = mentions.filter((m) => m.at < p.index).pop();
    return { ...p, car: (before || mentions[0]).car };
  });
}

function enforcePerCarPrices(text, owned, { askingFloor = false } = {}) {
  let next = String(text || "");
  let changed = 0;
  for (let i = owned.length - 1; i >= 0; i -= 1) {
    const p = owned[i];
    if (p.amount < 2000) continue;
    const v = mapVehicleRow(p.car);
    const floor = effectiveQuoteFloor(v);
    const asking = toMoneyNumber(v.askingPrice);
    let target = p.amount;
    if (asking != null && target > asking) target = asking;
    if (floor != null && target < floor) target = floor;
    if (askingFloor && asking != null && target < asking) target = asking;
    if (target !== p.amount) {
      next = next.slice(0, p.index) + formatMoney(target) + next.slice(p.index + p.length);
      changed += 1;
    }
  }
  return { text: next, adjusted: changed > 0, pricesRaised: changed };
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

const PAYOFF_RE =
  /\b(pay[\s-]?off|pay(?:ing)? (?:it |that |your \w+ )?off|negative equity|upside[\s-]?down|underwater|still owe|you owe|owed|owing|loan balance|remaining balance|roll (?:it|that|the \w+) (?:in|into)|saldo|deuda|debe[s]? todav[ií]a|todav[ií]a debe|equidad negativa|liquidar)\b/i;
const TRADE_TOPIC_RE =
  /trade[\s-]?in|\btrade\b|apprais|\bworth\b|intercambio|tasaci|aval[uú]o|su\s+(?:carro|auto|veh[ií]culo|camioneta)\s+actual|pay[\s-]?off|pay(?:ing)? (?:it |that |your \w+ )?off|negative equity|upside[\s-]?down|underwater|still owe|you owe|\bowed\b|\bowing\b|loan balance|remaining balance|\broll (?:it|that|the \w+) (?:in|into)\b|\bsaldo\b|\bdeuda\b|debe[s]? todav[ií]a|todav[ií]a debe|equidad negativa|liquidar/i;
const ANY_MONEY_RE =
  /\$\s?\d|\b\d{1,3}(?:,\d{3})+\b(?!\s*(?:miles|mi\b|millas|km))|\b\d+(?:\.\d)?\s?k\b|\b(?:\d[\d,.]*|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|veinte|treinta|cuarenta|cincuenta|cientos?)[\s-]+(?:dollars|bucks|thousand|grand|mil|d[oó]lares)\b/i;
const SPOKEN_TRADE_VALUE_RE =
  /(?:(?:for|on|toward|towards)\s+(?:your|the)\s+(?:[a-z0-9-]+\s+){0,3}trade|trade[\s-]?in\s+(?:value|credit|allowance|is worth|could (?:get|fetch|bring))|worth|appraise[sd]?\s+(?:at|for)|(?:give|get|offer)\s+you)\s+(?:about|around|roughly|up to|maybe|close to)?\s*(?:[a-z-]+\s+){0,3}(?:thousand|grand|mil)\b/i;
const TRADE_APPRAISAL_EN =
  "Our team will appraise your trade-in in person, so bring it by and we'll give you a real number.";
const TRADE_APPRAISAL_ES =
  "Nuestro equipo evaluará su vehículo de intercambio en persona; tráigalo y le damos un número real.";
const SPANISH_HINT_RE =
  /[¿¡ñ]|\b(?:usted|su|para|cuando|puede|gracias|carro|camioneta|cita|precio)\b/i;

/** True when a sentence states a dollar value for the buyer's trade-in. */
function sentenceQuotesTradeValue(sentence) {
  const s = String(sentence || "");
  if (!TRADE_TOPIC_RE.test(s)) return false;
  if (SPOKEN_TRADE_VALUE_RE.test(s)) return true;
  if (PAYOFF_RE.test(s) && ANY_MONEY_RE.test(s)) return true;
  if (/\b(?:give|offer|pay|get)\s+you\s+(?:about |around |up to )?\$\s?\d/i.test(s) ||
      /\b(?:le|te)\s+(?:damos|dar[ií]amos|ofrecemos|pagamos)\s+(?:unos |como )?\$\s?\d/i.test(s)) return true;
  PRICE_RE.lastIndex = 0;
  let match;
  while ((match = PRICE_RE.exec(s)) !== null) {
    if (nonSalePriceKind(s, match.index, match[0].length) === "trade") return true;
  }
  return false;
}

function quotesTradeInValue(text) {
  const sentences = String(text || "").match(/[^.!?]+(?:[.!?]+|$)/g) || [];
  return sentences.some(sentenceQuotesTradeValue);
}

/**
 * The AI must never quote a trade-in value (text, email or voice).
 * Any sentence that does is replaced with an in-person appraisal invite.
 */
const BUYER_TRADE_RE =
  /\b(trade[\s-]?in|to trade|my trade|trade (?:it|my)|pay[\s-]?off|pay (?:it )?off|negative equity|upside[\s-]?down|underwater|still owe|i owe|owe on|intercambio|a cuenta|cu[aá]nto me dan|debo|saldo|equidad negativa)\b/i;
const SALE_SENTENCE_RE =
  /\b(price|priced|asking|listed|otd|out[\s-]the[\s-]door|precio|cuesta|sale price)\b|\b(?:19|20)\d\d\s+[a-z]+\s+\S+[^$]{0,60}\$/i;

/** Buyer asked about a trade-in or payoff and the reply answers with a bare amount. */
function contextTradeValue(sentence, customerText) {
  if (!BUYER_TRADE_RE.test(String(customerText || ""))) return false;
  if (/\b(no|don['’]?t|do not|without|not)\b[^.?!]{0,15}\btrade|\bno tengo\b/i.test(customerText)) return false;
  return ANY_MONEY_RE.test(sentence) && !SALE_SENTENCE_RE.test(sentence);
}

function enforceNoTradeInValue(text, customerText = "") {
  const src = String(text || "");
  const sentences = src.match(/[^.!?]+(?:[.!?]+|$)/g);
  const quotes = (s) => sentenceQuotesTradeValue(s) || contextTradeValue(s, customerText);
  if (!sentences || !sentences.some(quotes)) {
    return { text: src, tradeValueRemoved: false };
  }
  const line = SPANISH_HINT_RE.test(src) ? TRADE_APPRAISAL_ES : TRADE_APPRAISAL_EN;
  let inserted = false;
  const kept = [];
  for (const sentence of sentences) {
    if (quotes(sentence)) {
      if (!inserted) {
        kept.push(` ${line}`);
        inserted = true;
      }
      continue;
    }
    kept.push(sentence);
  }
  const next = kept
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return { text: next, tradeValueRemoved: true };
}

const LENDERS_EN = "We work with several lenders, so come in and we'll review your options.";
const LENDERS_ES = "Trabajamos con varios prestamistas, así que venga y revisamos sus opciones.";
const APR_RE =
  /\d+(?:\.\d+)?\s?(?:%|percent|por ciento)|\b(?:apr|interest rate|tasa de inter[eé]s)\s+(?:of|is|at|de|es)\s+\d/i;
const FINANCE_TOPIC_RE = /\b(apr|interest|rate|rates|financ\w*|loan|credit|inter[eé]s|tasa|cr[eé]dito|pr[eé]stamo)\b/i;
const MONTHLY_AMOUNT_RE =
  /\$\s?\d[\d,]*(?:\.\d+)?\s*(?:\/\s*mo(?:nth)?\b|(?:a|per|each|every)\s+month\b|monthly\b|al mes\b|por mes\b|mensual\w*)|\b\d{2,4}\s*(?:dollars\s+|bucks\s+|d[oó]lares\s+)?(?:(?:a|per)\s+month\b|\/\s*mo\b|al mes\b|por mes\b)|\b(?:monthly payments?|payments?|mensualidad|pagos? mensuales?|letra)\s+(?:would be|will be|is|are|of|around|about|ser[ií]a|es|de)\s+(?:about |around |only |just |unos |como )?\$?\s?\d/i;

const SPOKEN_MONTHLY_RE =
  /\b(?:hundred|cien\w*|\w+cient[oa]s|quinient[oa]s)(?:[\s-]+\w+){0,3}?\s+(?:dollars\s+|bucks\s+|d[oó]lares\s+)?(?:(?:a|per)\s+month|monthly|al mes|por mes|mensual\w*)\b/i;
const BUYER_FINANCE_RE =
  /\b(monthly|a month|per month|payments?|apr|interest rate|mensual\w*|al mes|por mes|letra|tasa de inter[eé]s)\b/i;

/** True when a sentence states a monthly payment or an interest rate. */
function sentenceQuotesFinance(sentence, customerText = "") {
  const s = String(sentence || "");
  if (MONTHLY_AMOUNT_RE.test(s) || SPOKEN_MONTHLY_RE.test(s)) return true;
  if (APR_RE.test(s) && (FINANCE_TOPIC_RE.test(s) || /\b(apr|interest|tasa|inter[eé]s)\b/i.test(customerText))) return true;
  if (/\b(monthly|mensual\w*)\b/i.test(s) && /\$\s?\d/.test(s) && !SALE_SENTENCE_RE.test(s)) return true;
  if (BUYER_FINANCE_RE.test(String(customerText || "")) && !SALE_SENTENCE_RE.test(s)) {
    // A small bare amount right after a payment question reads as a payment.
    const amounts = [...s.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)].map((m) => toMoneyNumber(m[1]));
    if (amounts.some((a) => a >= 50 && a < 3000) && !/\b(off|discount|descuent|down|enganche|fee|cargo)\b/i.test(s)) return true;
  }
  return false;
}

function quotesFinanceTerms(text, customerText = "") {
  return String(text || "").split(/(?<=[.!?])\s+/).some((s) => sentenceQuotesFinance(s, customerText));
}

/** No made-up monthly payments or APRs on any channel. */
function enforceNoFinanceTerms(text, customerText = "") {
  const src = String(text || "");
  if (!quotesFinanceTerms(src, customerText)) return { text: src, financeRemoved: false };
  const es = SPANISH_HINT_RE.test(src) || /[áéíóú]|\b(el|la|los|las|es|ser[ií]a|al mes|mensual\w*|pago)\b/i.test(src);
  const line = es ? LENDERS_ES : LENDERS_EN;
  let inserted = false;
  const kept = [];
  for (const sentence of src.split(/(?<=[.!?])\s+/)) {
    if (!sentenceQuotesFinance(sentence, customerText)) kept.push(sentence);
    else if (!inserted) {
      kept.push(line);
      inserted = true;
    }
  }
  return { text: kept.join(" ").trim(), financeRemoved: true };
}

const BEST_OTD = "our best out-the-door price";
const INTERNAL_PRICE_TERMS = [
  /\b(?:(?:the|an|a|our)\s+)?authori[sz]ed\s+(?:otd|out[\s-]the[\s-]door)\s+(?:hard\s+)?floor(?:\s+price)?\b/gi,
  /\b(?:(?:the|an|a|our)\s+)?(?:otd|out[\s-]the[\s-]door)\s+(?:hard\s+)?floor(?:\s+price)?\b/gi,
  /\b(?:(?:the|an|a|our)\s+)?authori[sz]ed\s+(?:hard\s+)?floor(?:\s+price)?\b/gi,
  /\b(?:(?:the|an|a|our)\s+)?authori[sz]ed\s+(?:otd|out[\s-]the[\s-]door)\s+price\b/gi,
  /\b(?:(?:the|an|a|our)\s+)?(?:hard\s+)?floor\s+price\b/gi,
];

/** Buyers never hear internal terms like "authorized OTD floor" — only "our best out-the-door price". */
function scrubInternalPriceTerms(text) {
  let next = String(text || "");
  for (const re of INTERNAL_PRICE_TERMS) next = next.replace(re, BEST_OTD);
  // Spanish: "out-the-door price" is "precio final", never a literal "fuera de la puerta".
  next = next
    .replace(/\bprecio\s+(?:total\s+)?(?:de\s+)?(?:salida\s+)?fuera\s+de\s+la\s+puerta\b/gi, "precio final")
    .replace(/\bfuera\s+de\s+la\s+puerta\b/gi, "final")
    .replace(/(^|[^\p{L}])(l[oa]s?|te)\s+(esperamos|estaremos esperando)(?=$|[^\p{L}])/giu,
      (_, lead, word, verb) => `${lead}${word[0] === word[0].toUpperCase() ? "Le" : "le"} ${verb}`);
  return next.replace(/(^|[.!?]\s+)our best out-the-door price/g, "$1Our best out-the-door price");
}

// Inventory rows carry year/make/model/trim/miles/color/price only — no warranty, owner or accident history.
const NEW_CLAIM_RE =
  /\b(brand[\s-]?new|never been (?:owned|driven|titled|registered)|no (?:previous|prior) owners?|(?:hasn'?t|has not|never) had (?:any )?(?:previous |prior )?owners?|zero (?:previous )?owners|nuev[oa] de paquete|cero millas|sin due[nñ]os anteriores|nunca ha tenido due[nñ]os?)/i;
const UNSUPPORTED_FACT_RE =
  /\b(warrant(?:y|ies)|garant[ií]as?|one[\s-]owner|single[\s-]owner|\d+\s+(?:previous\s+|prior\s+)?owners?|(?:one|two|three)\s+(?:previous|prior)\s+owners?|clean\s+(?:carfax|title|history|record)|accident[\s-]free|(?:no|zero|0)\s+(?:reported\s+)?accidents?|never been in an accident|certified pre-?owned|\bcpo\b|un solo due[nñ]o|sin accidentes|cero accidentes|carfax limpio|historial limpio|carfax|autocheck|(?:clear|salvage|rebuilt|branded|lemon)\s+title|title\s+is\s+(?:clean|clear|salvage|rebuilt)|title\s+(?:has|shows|comes)|(?:has|with)\s+(?:a\s+)?(?:clean|clear)\s+title|been in (?:an |any )?accidents?|\d+\s+accidents?|t[ií]tulo\s+(?:limpio|salvage|reconstruido|claro)|t[ií]tulo\s+(?:est[aá]|es)\s+limpio|vehicle history|service records?|historial del veh[ií]culo)/i;
const FACT_HEDGE_RE =
  /\b(confirm|check|verify|look into|look that up|don'?t have|do not have|not sure|can'?t say|can'?t provide|cannot provide|team will|confirmar|confirma|verificar|revisar|no tengo|no estoy seguro|nuestro equipo)\b/i;
const FACT_CONFIRM_EN = "Our team will confirm that detail for you.";
const FACT_CONFIRM_ES = "Nuestro equipo le confirma ese detalle.";

function isPreOwned(vehicle) {
  if (!vehicle) return true;
  const condition = String(vehicle.condition || "").trim().toLowerCase();
  if (condition) return condition !== "new";
  const miles = Number(vehicle.mileage);
  return !(Number.isFinite(miles) && miles <= 500);
}

/** Replace any vehicle "fact" that is not in the inventory data with "our team will confirm". */
function enforceVehicleFacts(text, vehicle) {
  const src = String(text || "");
  if (!src) return { text: src, factsRemoved: 0 };
  const preOwned = isPreOwned(vehicle);
  let removed = 0;
  let confirmed = false;
  const parts = src.split(/(?<=[.!?])\s+/);
  const out = [];
  const stored = Object.values(vehicle?.history || historyFacts(vehicle)).filter(Boolean);
  for (const sentence of parts) {
    const fromData = stored.some((v) => sentence.toLowerCase().includes(v.toLowerCase()));
    const claim =
      !fromData &&
      !/\?\s*$/.test(sentence) &&
      !FACT_HEDGE_RE.test(sentence) &&
      (UNSUPPORTED_FACT_RE.test(sentence) || (preOwned && NEW_CLAIM_RE.test(sentence)));
    if (!claim) {
      out.push(sentence);
      continue;
    }
    removed += 1;
    if (confirmed) continue;
    confirmed = true;
    const es = /[ñáéíóú¿¡]|\b(el|la|los|las|tiene|est[aá]|nuestro|usted)\b/i.test(sentence);
    if (/warrant(?:y|ies)|garant[ií]as?/i.test(sentence)) out.push(es ? SPEC_CONFIRM_ES : SPEC_CONFIRM_EN);
    else out.push(es ? FACT_CONFIRM_ES : FACT_CONFIRM_EN);
  }
  return { text: removed ? out.join(" ") : src, factsRemoved: removed };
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
  floorUnlocked = false,
} = {}) {
  const isVoice = String(channel || "").toLowerCase() === "voice";
  // Outreach passes its own text as customerText; that is not a buyer question.
  const buyerAsk = isReengagement || String(customerText || "").trim() === String(text || "").trim() ? "" : customerText;
  const tradeChecked = enforceNoTradeInValue(scrubInternalPriceTerms(String(text || "").trim()), buyerAsk);
  const financeChecked = enforceNoFinanceTerms(tradeChecked.text, buyerAsk);
  const original = financeChecked.text;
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

  const historyChecked = enforceVehicleFacts(original, vehicle);
  const specChecked = enforceSpecFacts(historyChecked.text, vehicle);
  if (!isVoice && buyerAsk) {
    const { tokenize, namesSomeCar } = require("./brain/inventoryMatchService");
    const asksWarranty = /\b(warrant(?:y|ies)|garant[ií]as?)\b/i.test(buyerAsk) && !vehicle?.history?.warranty;
    const asks = asksWarranty || asksSpec(buyerAsk, { namesCar: namesSomeCar(tokenize(buyerAsk)) });
    if (asks && (specChecked.text.includes(SPEC_CONFIRM_EN) || specChecked.text.includes(SPEC_CONFIRM_ES))) {
      specChecked.text = specChecked.text
        .replace(SPEC_CONFIRM_EN, textSpecConfirm(buyerAsk, vehicle, "en"))
        .replace(SPEC_CONFIRM_ES, textSpecConfirm(buyerAsk, vehicle, "es"));
      specChecked.removed += 1;
    }
    const body = specChecked.text;
    if (asks && !/confirm/i.test(body)) {
      const es = /[ñáéíóú¿¡]|\b(el|la|los|las|tiene|tenemos|nuestro|usted|que)\b/i.test(body);
      const line = specAnswer(buyerAsk, vehicle, es ? "es" : "en")
        .replace(es ? SPEC_CONFIRM_ES : SPEC_CONFIRM_EN, textSpecConfirm(buyerAsk, vehicle, es ? "es" : "en"));
      const stored = specKeys(buyerAsk).map((k) => vehicle?.specFacts?.[k]).filter(Boolean);
      if (!stored.length || !stored.every((v) => body.toLowerCase().includes(v.toLowerCase())) || /confirm/i.test(line)) {
        const greeting = body.match(/^((?:Hi|Hello|Hey|Dear|Hola|Estimad[oa])\b[^\n,.!?]{0,40}[,!]\s+)/i);
        if (greeting && /\n/.test(greeting[1])) {
          specChecked.text = `${greeting[1]}${line} ${body.slice(greeting[1].length)}`;
        } else if (greeting && /,\s*$/.test(greeting[1])) {
          specChecked.text = `${greeting[1].trim().replace(/,$/, "!")} ${line} ${body.slice(greeting[1].length).replace(/^\p{L}/u, (c) => c.toUpperCase())}`;
        } else if (greeting) {
          specChecked.text = `${greeting[1]}${line} ${body.slice(greeting[1].length)}`;
        } else {
          specChecked.text = `${line} ${body}`;
        }
        specChecked.removed += 1;
      }
    }
  }
  const factsChecked = { text: specChecked.text, factsRemoved: historyChecked.factsRemoved + specChecked.removed };
  const currentId = pinnedRow?.id || vehicleHint?.id || null;
  const owned = isVoice ? perCarPrices(factsChecked.text, inventory, currentId) : null;
  const pinnedChecked = pinnedRow && !owned
    ? enforcePinnedCarPrice(factsChecked.text, vehicle)
    : { text: factsChecked.text, adjusted: false };
  const priced = owned
    ? enforcePerCarPrices(pinnedChecked.text, owned, { askingFloor: !floorUnlocked })
    : enforceNeverBelowFloor(pinnedChecked.text, floor);
  priced.adjusted = Boolean(
    priced.adjusted || pinnedChecked.adjusted || tradeChecked.tradeValueRemoved || factsChecked.factsRemoved ||
      financeChecked.financeRemoved
  );

  if (isVoice) {
    const spoken = ensureSpokenFees(priced.text);
    return {
      text: spoken.text,
      adjusted: priced.adjusted,
      tradeValueRemoved: tradeChecked.tradeValueRemoved,
      pricesRaised: priced.pricesRaised || 0,
      perCar: Boolean(owned),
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
    tradeValueRemoved: tradeChecked.tradeValueRemoved,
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
  nonSalePriceKind,
  quotesTradeInValue,
  enforceNoTradeInValue,
  enforceNoFinanceTerms,
  historyFacts,
  quotesFinanceTerms,
  LENDERS_EN,
  LENDERS_ES,
  TRADE_APPRAISAL_EN,
  TRADE_APPRAISAL_ES,
  FACT_CONFIRM_EN,
  FACT_CONFIRM_ES,
  scrubInternalPriceTerms,
  enforceVehicleFacts,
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
