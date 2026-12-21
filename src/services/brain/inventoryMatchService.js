/**
 * STEP 1: free-text → ranked LIVE inventory matches for Model 31 Brain.
 */
const pool = require("../../config/database");

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "do",
  "does",
  "did",
  "you",
  "your",
  "have",
  "has",
  "any",
  "got",
  "get",
  "for",
  "and",
  "or",
  "to",
  "of",
  "in",
  "on",
  "at",
  "with",
  "about",
  "looking",
  "interested",
  "available",
  "availability",
  "still",
  "there",
  "this",
  "that",
  "car",
  "cars",
  "vehicle",
  "vehicles",
  "please",
  "can",
  "could",
  "would",
  "want",
  "need",
  "info",
  "information",
  "price",
  "pricing",
  "cost",
  "how",
  "much",
  "what",
  "when",
  "where",
  "who",
  "why",
  "hi",
  "hey",
  "hello",
  "thanks",
  "thank",
]);

function tokenize(text) {
  return (
    String(text || "")
      .toLowerCase()
      .match(/[a-z0-9]{2,}/g)
      ?.filter((t) => !STOP_WORDS.has(t)) || []
  );
}

function searchableVehicle(row) {
  return [
    row.year,
    row.make,
    row.model,
    row.trim,
    row.color,
    row.stock_number,
    row.vin,
    row.vehicle,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function scoreVehicle(row, tokens) {
  if (!tokens.length) return 0;
  const hay = searchableVehicle(row);
  let score = 0;
  for (const token of tokens) {
    if (hay.includes(token)) score += token.length >= 4 ? 2 : 1;
  }
  const make = String(row.make || "").toLowerCase();
  const model = String(row.model || "").toLowerCase();
  if (make && tokens.includes(make)) score += 3;
  if (model && tokens.some((t) => model.includes(t) || t.includes(model))) score += 4;
  return score;
}

/** 2 = model, stock, or VIN named; 1 = only the make named; 0 = not named. */
function namesVehicle(row, tokens) {
  if (!tokens.length) return 0;
  const make = String(row.make || "").toLowerCase();
  const model = String(row.model || "").toLowerCase();
  const modelWords = model.match(/[a-z0-9]{2,}/g) || [];
  const stock = String(row.stock_number || "").toLowerCase();
  const vin = String(row.vin || "").toLowerCase();
  const exact = tokens.some(
    (t) =>
      modelWords.includes(t) ||
      (model && t.length >= 3 && model.includes(t)) ||
      (stock && t === stock) ||
      (vin && t === vin)
  );
  if (exact) return 2;
  return make && tokens.includes(make) ? 1 : 0;
}

function mapVehicle(row) {
  return {
    id: row.id,
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim || "",
    color: row.color || "",
    mileage: row.mileage,
    vin: row.vin || "",
    stockNumber: row.stock_number || "",
    vehicle: row.vehicle || "",
    askingPrice: row.price != null ? Number(row.price) : null,
    minPrice: row.min_price != null ? Number(row.min_price) : null,
    oemMapPrice: row.oem_map_price != null ? Number(row.oem_map_price) : null,
    status: row.status,
  };
}

const PIN_HOURS = 48;

const SWITCH_OR_BROWSE_RE =
  /(?:^|[^\p{L}])(changed my mind|different car|different vehicle|something else|other cars|other vehicles|other options|what else|what do you have|besides|instead|otro\s+carro|otros\s+carros|otro\s+veh[ií]culo|qu[eé]\s+m[aá]s\s+tienen|qu[eé]\s+otros|adem[aá]s\s+de|cambi[eé]\s+de\s+opini[oó]n|otras\s+opciones|algo\s+m[aá]s|otra\s+cosa|qu[eé]\s+m[aá]s\s+hay)(?=$|[^\p{L}])/iu;

const CAR_MAKES = new Set([
  "acura", "audi", "bmw", "buick", "cadillac", "chevy", "chevrolet", "chrysler", "dodge",
  "ford", "genesis", "gmc", "honda", "hyundai", "infiniti", "jaguar", "jeep", "kia", "lexus",
  "lincoln", "mazda", "mercedes", "benz", "mini", "mitsubishi", "nissan", "porsche", "ram",
  "subaru", "tesla", "toyota", "volkswagen", "vw", "volvo",
]);

const CAR_MODELS = new Set([
  "accord", "civic", "crv", "pilot", "odyssey", "camry", "corolla", "rav4", "highlander",
  "tacoma", "tundra", "f150", "explorer", "escape", "mustang", "bronco", "silverado",
  "equinox", "tahoe", "suburban", "malibu", "altima", "sentra", "rogue", "pathfinder",
  "elantra", "sonata", "tucson", "santa", "optima", "sorento", "sportage", "telluride",
  "wrangler", "cherokee", "charger", "durango", "outback", "forester", "crosstrek",
  "jetta", "tiguan", "cx5", "mazda3", "sierra",
]);

function asksForModel(tokens) {
  return tokens.some((t) => CAR_MODELS.has(t));
}

function namesSomeCar(tokens) {
  return tokens.some((t) => CAR_MAKES.has(t) || CAR_MODELS.has(t));
}

async function loadLiveInventory(dealershipId, limit = 500) {
  const [rows] = await pool.query(
    `SELECT id, year, make, model, trim, mileage, color, vin, stock_number, vehicle,
            price, min_price, oem_map_price, status
     FROM merchandising_vehicles
     WHERE dealership_id = ?
       AND status = 'LIVE'
     ORDER BY updated_at DESC
     LIMIT ?`,
    [dealershipId, limit]
  );
  return rows;
}

function rowLabel(row) {
  return (
    String(row.vehicle || "").trim() ||
    [row.year, row.make, row.model, row.trim].filter(Boolean).join(" ")
  );
}

async function pinVehicle(leadId, row) {
  if (!leadId || !row?.id) return;
  try {
    await pool.query(
      `UPDATE leads
       SET pinned_vehicle_id = ?, pinned_vehicle_label = ?, pinned_vehicle_at = UTC_TIMESTAMP()
       WHERE id = ?`,
      [row.id, rowLabel(row).slice(0, 191), leadId]
    );
  } catch (err) {
    console.error("[BRAIN] pin vehicle failed:", err.message);
  }
}

async function clearPinnedVehicle(leadId) {
  if (!leadId) return;
  try {
    await pool.query(
      `UPDATE leads
       SET pinned_vehicle_id = NULL, pinned_vehicle_label = NULL, pinned_vehicle_at = NULL
       WHERE id = ?`,
      [leadId]
    );
  } catch (err) {
    console.error("[BRAIN] clear pinned vehicle failed:", err.message);
  }
}

async function findAvailableSample(dealershipId, { excludeId = null, excludeVin = null, limit = 5 } = {}) {
  const where = ["dealership_id = ?", "status = 'LIVE'"];
  const params = [dealershipId];
  if (excludeId) {
    where.push("id <> ?");
    params.push(excludeId);
  }
  if (excludeVin) {
    where.push("(vin IS NULL OR vin <> ?)");
    params.push(excludeVin);
  }
  params.push(Math.max(1, Number(limit) || 5));
  const [rows] = await pool.query(
    `SELECT id, year, make, model, trim, mileage, color, vin, stock_number, vehicle,
            price, min_price, oem_map_price, status
     FROM merchandising_vehicles
     WHERE ${where.join(" AND ")}
     ORDER BY updated_at DESC
     LIMIT ?`,
    params
  );
  return rows;
}

async function loadPinnedRow(dealershipId, leadId) {
  if (!leadId) return null;
  try {
    const [pins] = await pool.query(
      `SELECT pinned_vehicle_id
       FROM leads
       WHERE id = ?
         AND pinned_vehicle_id IS NOT NULL
         AND pinned_vehicle_at >= UTC_TIMESTAMP() - INTERVAL ${PIN_HOURS} HOUR
       LIMIT 1`,
      [leadId]
    );
    const vehicleId = pins[0]?.pinned_vehicle_id;
    if (!vehicleId) return null;
    const [rows] = await pool.query(
      `SELECT id, year, make, model, trim, mileage, color, vin, stock_number, vehicle,
              price, min_price, oem_map_price, status
       FROM merchandising_vehicles
       WHERE id = ? AND dealership_id = ? AND status = 'LIVE'
       LIMIT 1`,
      [vehicleId, dealershipId]
    );
    return rows[0] || null;
  } catch (err) {
    console.error("[BRAIN] pinned vehicle load failed:", err.message);
    return null;
  }
}

function rankRows(rows, tokens) {
  return rows
    .map((row) => ({ row, score: scoreVehicle(row, tokens), named: namesVehicle(row, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.named - a.named || b.score - a.score);
}

function namedRows(ranked, tokens) {
  const need = asksForModel(tokens) ? 2 : 1;
  return ranked.filter((x) => x.named >= need).map((x) => x.row);
}

function askedYear(tokens) {
  for (const t of tokens) {
    if (/^(199\d|20[0-3]\d)$/.test(t)) return Number(t);
  }
  return null;
}

/**
 * 3-case routing:
 *  Case A (switch / browse / car not in stock): clear MySQL pin, return up to 5 other LIVE cars.
 *  Case B (named car in stock): pin it in MySQL for 48h and return it.
 *  Case C (general follow-up): keep the pinned car (or lead's known car).
 * Never falls back to random rows on a cold follow-up.
 */
async function matchInventory(
  dealershipId,
  buyerMessage,
  { limit = 5, leadId = null, knownVehicle = "" } = {}
) {
  const rawMessage = String(buyerMessage || "").trim();
  const tokens = tokenize(rawMessage);
  const rows = await loadLiveInventory(dealershipId);
  const result = (picked, source, extra = {}) => ({
    matches: picked.slice(0, limit).map(mapVehicle),
    tokens,
    matchedByToken: picked.length > 0 && source !== "browse",
    source,
    pinnedLabel: picked.length && source !== "loose" && source !== "browse" ? rowLabel(picked[0]) : "",
    ...extra,
  });
  if (!rows.length) return result([], "none");

  const isSwitchOrBrowse = SWITCH_OR_BROWSE_RE.test(rawMessage);
  const ranked = rankRows(rows, tokens);
  let named = namedRows(ranked, tokens);
  const year = askedYear(tokens);
  if (year && named.length) {
    const yearMatched = named.filter((r) => Number(r.year) === year);
    named = yearMatched;
  }

  // If caller says "besides the Silverado" or "other cars", ignore a match that is ONLY the old pinned car.
  const prevPinned = await loadPinnedRow(dealershipId, leadId);
  if (isSwitchOrBrowse && prevPinned && named.length) {
    named = named.filter((r) => r.id !== prevPinned.id);
  }

  // Case B: Caller named a car we DO have in stock -> pin it
  if (named.length) {
    await pinVehicle(leadId, named[0]);
    return result(named, "named");
  }

  // Case A: Caller wants a different car/brand not in stock OR is browsing other inventory
  if (isSwitchOrBrowse || namesSomeCar(tokens)) {
    await clearPinnedVehicle(leadId);
    const sample = await findAvailableSample(dealershipId, {
      excludeId: prevPinned?.id || null,
      limit: Math.min(5, limit),
    });
    return result(sample, "browse", {
      requestedText: rawMessage.slice(0, 80),
      excludedVehicle: prevPinned ? rowLabel(prevPinned) : "",
    });
  }

  // Case C: General follow-up -> keep pinned car
  if (prevPinned) return result([prevPinned], "pinned");

  const knownTokens = tokenize(knownVehicle);
  const known = namedRows(rankRows(rows, knownTokens), knownTokens);
  if (known.length) {
    await pinVehicle(leadId, known[0]);
    return result(known, "known");
  }

  if (ranked.length) return result(ranked.map((x) => x.row), "loose");
  return result([], "none");
}

module.exports = {
  PIN_HOURS,
  SWITCH_OR_BROWSE_RE,
  tokenize,
  namesVehicle,
  matchInventory,
  loadLiveInventory,
  loadPinnedRow,
  pinVehicle,
  clearPinnedVehicle,
  findAvailableSample,
  mapVehicle,
};
