/**
 * STEP 1: free-text → ranked LIVE inventory matches for Model 31 Brain.
 */
const pool = require("../../config/database");
const { specFacts } = require("../vehicleSpecs");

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

/** "F-150" / "f 150" / "CX-5" / "CR-V" → "f150" / "cx5" / "crv" so model codes stay one token. */
function joinModelCodes(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\b([a-z]{1,3})-(\d{1,4})\b/g, "$1$2")
    .replace(/\b(f|cx|rav|rx|nx|gx)\s(\d{1,3})\b/g, "$1$2")
    .replace(/\b([a-z]{2})-([a-z])\b/g, "$1$2");
}

function tokenize(text) {
  return joinModelCodes(text).match(/[a-z0-9]{2,}/g)?.filter((t) => !STOP_WORDS.has(t)) || [];
}

function compact(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Word-level hit: numbers must match a whole word ("150" never matches "1500");
 * letters may match the start of a word ("silv" → "silverado").
 */
function wordHit(hay, token) {
  const tail = /^\d+$/.test(token) ? "(?![a-z0-9])" : "";
  return new RegExp(`(?:^|[^a-z0-9])${escapeRe(token)}${tail}`).test(hay);
}

function searchableVehicle(row) {
  return [
    row.year,
    row.make,
    row.model,
    compact(row.model),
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

function modelHit(model, token) {
  if (!model) return false;
  const words = model.match(/[a-z0-9]{2,}/g) || [];
  if (words.includes(token) || compact(model) === token) return true;
  return token.length >= 4 && /^[a-z]+$/.test(token) && wordHit(model, token);
}

function scoreVehicle(row, tokens) {
  if (!tokens.length) return 0;
  const hay = searchableVehicle(row);
  let score = 0;
  for (const token of tokens) {
    if (wordHit(hay, token)) score += token.length >= 4 ? 2 : 1;
  }
  const make = String(row.make || "").toLowerCase();
  const model = String(row.model || "").toLowerCase();
  if (make && tokens.includes(make)) score += 3;
  if (tokens.some((t) => modelHit(model, t))) score += 4;
  return score;
}

/** 2 = model, stock, or VIN named; 1 = only the make named; 0 = not named. */
function namesVehicle(row, tokens) {
  if (!tokens.length) return 0;
  const make = String(row.make || "").toLowerCase();
  const model = String(row.model || "").toLowerCase();
  const stock = String(row.stock_number || "").toLowerCase();
  const vin = String(row.vin || "").toLowerCase();
  const exact = tokens.some(
    (t) => modelHit(model, t) || (stock && t === stock) || (vin && t === vin)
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
    specFacts: specFacts(row),
  };
}

const PIN_HOURS = 48;

const SWITCH_OR_BROWSE_RE =
  /(?:^|[^\p{L}])(changed my mind|different car|different vehicle|something else|other cars|other vehicles|other options|what else|what do you have|besides|instead|otro\s+carro|otros\s+carros|otro\s+veh[ií]culo|qu[eé]\s+m[aá]s\s+tienen|qu[eé]\s+otros|adem[aá]s\s+de|cambi[eé]\s+de\s+opini[oó]n|otras\s+opciones|algo\s+m[aá]s|otra\s+cosa|qu[eé]\s+m[aá]s\s+hay)(?=$|[^\p{L}])/iu;

// "Actually forget the Honda Civic, tell me about the Silverado" → the Civic part is dismissed, not requested.
const DISMISS_RE =
  /(?:^|[^\p{L}])(?:forget(?:\s+about)?|never\s?mind|not\s+the|instead\s+of|rather\s+than|olv[ií]da(?:te)?(?:\s+de)?|no\s+quiero)\s+([^,.;!?]*?)(?=\s*(?:[,.;!?]|(?:^|\s)(?:tell|show|what|how|give|and|but|i\s+want|let'?s|y|pero|quiero|mejor|dime|mu[eé]strame)(?=\s|$)|$))/giu;

function splitDismissed(text) {
  const dismissed = [];
  const kept = String(text || "").replace(DISMISS_RE, (_, span) => {
    dismissed.push(span);
    return " ";
  });
  return { kept, dismissed: dismissed.join(" ") };
}

const CAR_MAKES = new Set([
  "acura", "audi", "bmw", "buick", "cadillac", "chevy", "chevrolet", "chrysler", "dodge",
  "ford", "genesis", "gmc", "honda", "hyundai", "infiniti", "jaguar", "jeep", "kia", "lexus",
  "lincoln", "mazda", "mercedes", "benz", "mini", "mitsubishi", "nissan", "porsche", "ram",
  "subaru", "tesla", "toyota", "volkswagen", "vw", "volvo",
  "lamborghini", "lambo", "ferrari", "bentley", "maserati", "mclaren", "bugatti", "fiat",
  "polestar", "rivian", "scion", "pontiac", "hummer",
]);

const CAR_MODELS = new Set([
  "accord", "civic", "crv", "pilot", "odyssey", "camry", "corolla", "rav4", "highlander",
  "tacoma", "tundra", "f150", "explorer", "escape", "mustang", "bronco", "silverado",
  "equinox", "tahoe", "suburban", "malibu", "altima", "sentra", "rogue", "pathfinder",
  "elantra", "sonata", "tucson", "santa", "optima", "sorento", "sportage", "telluride",
  "wrangler", "cherokee", "charger", "durango", "outback", "forester", "crosstrek",
  "jetta", "tiguan", "cx5", "mazda3", "sierra",
  "urus", "huracan", "corvette", "camaro", "prius",
  "4runner", "palisade", "sienna", "maxima", "versa",
  "murano", "escalade", "yukon", "forte",
]);

// Body style by model (inventory rows have no category column). Ram is all trucks.
const CATEGORY_MODELS = {
  truck: [
    "f150", "f250", "f350", "silverado", "sierra", "tacoma", "tundra", "ranger", "colorado", "canyon",
    "frontier", "titan", "ridgeline", "gladiator", "maverick", "santa cruz", "1500", "2500", "3500",
  ],
  suv: [
    "crv", "hrv", "pilot", "passport", "rav4", "highlander", "4runner", "sequoia", "land cruiser",
    "explorer", "escape", "edge", "expedition", "bronco", "equinox", "tahoe", "suburban", "traverse",
    "trailblazer", "blazer", "trax", "rogue", "pathfinder", "murano", "kicks", "armada", "tucson",
    "santa fe", "palisade", "kona", "venue", "sorento", "sportage", "telluride", "seltos", "soul",
    "wrangler", "cherokee", "compass", "renegade", "durango", "outback", "forester", "crosstrek",
    "ascent", "tiguan", "atlas", "taos", "cx5", "cx30", "cx50", "cx9", "cx90", "rdx", "mdx", "x1",
    "x3", "x5", "x7", "q3", "q5", "q7", "nx", "rx", "gx", "ux", "yukon", "terrain", "acadia",
    "enclave", "encore", "envision", "escalade", "navigator", "aviator", "nautilus", "corsair",
    "xc40", "xc60", "xc90", "model y", "model x", "glc", "gle", "gla", "glb", "macan", "cayenne",
    "outlander", "eclipse cross", "qx50", "qx60", "qx80", "gv70", "gv80", "xt4", "xt5", "xt6",
  ],
  sedan: [
    "accord", "civic", "camry", "corolla", "avalon", "altima", "sentra", "maxima", "versa", "malibu",
    "impala", "elantra", "sonata", "optima", "k5", "forte", "rio", "jetta", "passat", "arteon",
    "mazda3", "mazda6", "impreza", "legacy", "wrx", "charger", "challenger", "300", "model 3",
    "model s", "es", "is", "ls", "tlx", "ilx", "a3", "a4", "a6", "3 series", "5 series", "c class",
    "e class", "g70", "g80", "ct4", "ct5", "s60", "s90", "mirage", "insight", "mustang",
  ],
  van: ["odyssey", "sienna", "pacifica", "carnival", "transit", "sprinter", "express", "promaster", "voyager"],
};

const CATEGORY_INFO = {
  truck: { key: "truck", en: "trucks", es: "trocas", esThese: "estas" },
  suv: { key: "suv", en: "SUVs", es: "SUVs", esThese: "estas" },
  sedan: { key: "sedan", en: "sedans", es: "sedanes", esThese: "estos" },
  van: { key: "van", en: "vans", es: "vans", esThese: "estas" },
};

const CATEGORY_ASK = [
  ["truck", /(?:^|[^\p{L}])(trucks?|pick[\s-]?ups?|trocas?|camionetas?\s+pick[\s-]?up)(?=$|[^\p{L}])/iu],
  ["suv", /(?:^|[^\p{L}])(suvs?|crossovers?|guaguas?|todoterrenos?)(?=$|[^\p{L}])/iu],
  ["sedan", /(?:^|[^\p{L}])(sedans?|sed[aá]n|sedanes)(?=$|[^\p{L}])/iu],
  ["van", /(?:^|[^\p{L}])(vans?|minivans?)(?=$|[^\p{L}])/iu],
];
const CAMIONETA_RE = /(?:^|[^\p{L}])camionetas?(?=$|[^\p{L}])/iu;
const OWN_VEHICLE_RE =
  /(trade|my\s+(?:truck|suv|car|van|sedan)|mi\s+(?:troca|camioneta|guagua|carro)|tengo\s+una?\s+(?:troca|camioneta|guagua))/iu;

/** "not interested in a truck" / "no quiero una troca" rejects that body style. */
const REJECTED_CATEGORY_RE =
  /(?:not (?:really )?(?:interested in|looking for|into)|(?:don['’]?t|do not) (?:want|need|like)|no quiero|no me interesa|no busco)\s+(?:a |an |any |the |una? |el |la )?(?:trucks?|pick[\s-]?ups?|suvs?|sedans?|sed[aá]n|sedanes|vans?|trocas?|camionetas?|guaguas?)/giu;

/** Category the buyer is shopping for ("what trucks do you have", "tienen trocas"), or []. */
function requestedCategories(text) {
  const src = String(text || "").replace(REJECTED_CATEGORY_RE, " ");
  if (!src.trim() || OWN_VEHICLE_RE.test(src)) return [];
  const keys = CATEGORY_ASK.filter(([, re]) => re.test(src)).map(([key]) => key);
  if (!keys.length && CAMIONETA_RE.test(src)) return ["truck", "suv"];
  return keys;
}

const CARS_INFO = { key: "car", en: "cars", es: "carros", esThese: "estos" };

/**
 * The word for the cars actually listed: one body style → its word ("sedans");
 * a mix → "cars". Nothing listed → the asked categories ("sedans or SUVs").
 */
function categoryInfoFor(listedRows, asked = []) {
  const keys = [...new Set(listedRows.map(rowCategory).filter(Boolean))];
  if (listedRows.length) {
    return keys.length === 1 && CATEGORY_INFO[keys[0]] ? CATEGORY_INFO[keys[0]] : CARS_INFO;
  }
  const infos = asked.map((k) => CATEGORY_INFO[k]).filter(Boolean);
  if (infos.length === 1) return infos[0];
  if (!infos.length) return CARS_INFO;
  return {
    key: infos.map((i) => i.key).join("_"),
    en: infos.map((i) => i.en).join(" or "),
    es: infos.map((i) => i.es).join(" o "),
    esThese: "estos",
  };
}

/** "the truck" / "that sedan" / "la troca" = one car already being discussed, not a category ask. */
function refersToOneVehicle(text) {
  const src = String(text || "");
  const definite =
    /(?:^|[^\p{L}])(the|that|this|esa|esta|la|el)\s+(?:[\p{L}]+\s+)?(truck|pick[\s-]?up|sedan|sed[aá]n|suv|van|troca|camioneta)(?=$|[^\p{L}])/iu;
  const browsing =
    /(?:^|[^\p{L}])(trucks|pick[\s-]?ups|sedans|sedanes|suvs|vans|trocas|camionetas|any|what|which|other|others|otras?|otros?|qu[eé]|cu[aá]les|between|or|o)(?=$|[^\p{L}])/iu;
  return definite.test(src) && !browsing.test(src);
}

function rowCategory(row) {
  const make = String(row.make || "").toLowerCase();
  if (make === "ram") return "truck";
  const model = String(row.model || "").toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ").trim();
  const modelCompact = compact(row.model);
  const words = model.split(" ");
  for (const [category, models] of Object.entries(CATEGORY_MODELS)) {
    for (const name of models) {
      if (name.includes(" ")) {
        if (model.includes(name)) return category;
      } else if (words.includes(name) || modelCompact === name) {
        return category;
      }
    }
  }
  return "";
}

const MAKE_ALIAS = { chevy: "chevrolet", vw: "volkswagen", lambo: "lamborghini", benz: "mercedes" };
const MODEL_MAKES = {
  honda: "accord civic crv hrv pilot odyssey ridgeline passport insight fit",
  toyota: "camry corolla rav4 highlander tacoma tundra prius 4runner sienna sequoia avalon",
  ford: "f150 f250 f350 explorer escape mustang bronco ranger maverick expedition edge transit",
  chevrolet: "silverado equinox tahoe suburban malibu corvette camaro colorado traverse trax impala",
  nissan: "altima sentra rogue pathfinder maxima versa murano frontier titan kicks armada",
  hyundai: "elantra sonata tucson santa palisade kona venue accent",
  kia: "optima sorento sportage telluride forte k5 rio soul seltos carnival",
  jeep: "wrangler cherokee gladiator compass renegade",
  dodge: "charger durango challenger",
  subaru: "outback forester crosstrek ascent impreza legacy wrx",
  volkswagen: "jetta tiguan atlas taos passat",
  mazda: "cx5 cx30 cx50 cx9 cx90 mazda3 mazda6",
  gmc: "sierra yukon terrain acadia canyon",
  cadillac: "escalade",
  lamborghini: "urus huracan",
};
const MAKE_OF_MODEL = new Map(
  Object.entries(MODEL_MAKES).flatMap(([make, models]) => models.split(" ").map((m) => [m, make]))
);

function makeKey(make) {
  const key = String(make || "").toLowerCase().trim();
  if (key.startsWith("mercedes")) return "mercedes";
  return MAKE_ALIAS[key] || key;
}

/** Makes the caller asked for, named directly or implied by a model ("Accord" → honda). */
function requestedMakes(rows, tokens) {
  const makes = new Set();
  for (const raw of tokens) {
    const t = MAKE_ALIAS[raw] || raw;
    if (CAR_MAKES.has(t)) makes.add(t);
    else if (MAKE_OF_MODEL.has(t)) makes.add(MAKE_OF_MODEL.get(t));
  }
  for (const row of rows) {
    if (namesVehicle(row, tokens) > 0 && row.make) makes.add(makeKey(row.make));
  }
  return makes;
}

/** Same-make cars first (same model ahead of the rest), then every other car in its original order. */
function sameMakeFirst(rows, tokens) {
  const makes = requestedMakes(rows, tokens);
  if (!makes.size) return rows;
  const rank = (r) => (!makes.has(makeKey(r.make)) ? 2 : namesVehicle(r, tokens) === 2 ? 0 : 1);
  return rows.map((r, i) => ({ r, i, k: rank(r) })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.r);
}

function asksForModel(tokens) {
  return tokens.some((t) => CAR_MODELS.has(t));
}

function namesSomeCar(tokens) {
  return tokens.some((t) => CAR_MAKES.has(t) || CAR_MODELS.has(t));
}

async function loadLiveInventory(dealershipId, limit = 500) {
  const [rows] = await pool.query(
    `SELECT *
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
      `SELECT *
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
  const { kept, dismissed } = splitDismissed(rawMessage);
  const tokens = tokenize(kept);
  const dismissedTokens = tokenize(dismissed);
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

  const prevPinned = await loadPinnedRow(dealershipId, leadId);
  const isDismissed = (row) =>
    dismissedTokens.length > 0 && namesVehicle(row, dismissedTokens) > 0 && namesVehicle(row, tokens) === 0;
  const pinnedDismissed = Boolean(prevPinned && isDismissed(prevPinned));
  const isSwitchOrBrowse = SWITCH_OR_BROWSE_RE.test(rawMessage) || pinnedDismissed;
  const ranked = rankRows(rows, tokens).filter((x) => !isDismissed(x.row));
  let named = namedRows(ranked, tokens);
  const year = askedYear(tokens);
  if (year && named.length) {
    const yearMatched = named.filter((r) => Number(r.year) === year);
    named = yearMatched;
  }

  // If caller says "besides the Silverado" or "other cars", ignore a match that is ONLY the old pinned car.
  if (isSwitchOrBrowse && prevPinned && named.length) {
    named = named.filter((r) => r.id !== prevPinned.id);
  }

  // Case B: Caller named a car we DO have in stock -> pin it
  if (named.length) {
    await pinVehicle(leadId, named[0]);
    return result(named, "named");
  }

  // Category ask ("what trucks do you have", "tienen trocas") -> the real rows of that body style.
  const categories = requestedCategories(kept);
  const aboutPinned = Boolean(
    prevPinned && categories.includes(rowCategory(prevPinned)) && refersToOneVehicle(kept)
  );
  if (categories.length && !namesSomeCar(tokens) && !aboutPinned) {
    const inCategory = rows.filter((row) => categories.includes(rowCategory(row)) && !isDismissed(row));
    if (inCategory.length === 1) {
      await pinVehicle(leadId, inCategory[0]);
      return result(inCategory, "named", { category: categoryInfoFor(inCategory, categories) });
    }
    if (inCategory.length > 1) {
      return result(inCategory, "category", {
        category: categoryInfoFor(inCategory.slice(0, limit), categories),
        pinnedLabel: "",
      });
    }
    const sample = await findAvailableSample(dealershipId, { limit: Math.min(5, limit) });
    return result(sample, "browse", {
      requestedText: rawMessage.slice(0, 80),
      category: categoryInfoFor([], categories),
      categoryMissing: true,
    });
  }

  // Case A: Caller wants a different car/brand not in stock OR is browsing other inventory
  if (isSwitchOrBrowse || namesSomeCar(tokens)) {
    await clearPinnedVehicle(leadId);
    let sample = await findAvailableSample(dealershipId, {
      excludeId: prevPinned?.id || null,
      limit: Math.min(5, limit),
    });
    if (!isSwitchOrBrowse && requestedMakes(rows, tokens).size) {
      const others = rows.filter((r) => String(r.id) !== String(prevPinned?.id || "") && !isDismissed(r));
      sample = sameMakeFirst(others, tokens).slice(0, Math.min(5, limit));
    }
    return result(sample, "browse", {
      requestedText: rawMessage.slice(0, 80),
      excludedVehicle: prevPinned ? rowLabel(prevPinned) : "",
    });
  }

  // Case C: General follow-up -> keep pinned car
  if (prevPinned && !pinnedDismissed) return result([prevPinned], "pinned");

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
  splitDismissed,
  requestedCategories,
  rowCategory,
  categoryInfoFor,
  refersToOneVehicle,
  namesSomeCar,
  asksForModel,
  requestedMakes,
  sameMakeFirst,
  makeKey,
  rowLabel,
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
