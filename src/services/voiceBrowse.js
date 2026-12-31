/**
 * Voice inventory browsing: "what else do you have?", out-of-stock cars, budget and lifestyle asks.
 * Replies are built from the dealer's LIVE inventory in code, never left to the model.
 */
const pool = require("../config/database");
const {
  loadLiveInventory,
  loadPinnedRow,
  mapVehicle,
  tokenize,
  namesVehicle,
  namesSomeCar,
  asksForModel,
  requestedMakes,
  sameMakeFirst,
  makeKey,
  splitDismissed,
  requestedCategories,
  rowCategory,
  categoryInfoFor,
  refersToOneVehicle,
  rowLabel,
} = require("./brain/inventoryMatchService");
const { effectiveQuoteFloor } = require("./model31ComplianceGuard");
const { speakPricesInSpanish, spelledPricesToDigits, wordsToNumber } = require("./voiceSpanish");
const { sanitizeVoiceOutput } = require("./brain/voicePromptLayer");

const MAX_WORDS = 45;
const STATE_TTL_MS = 2 * 60 * 60 * 1000;
const callStates = new Map();
const lotCache = new Map();

function fold(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

function wordCount(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

function money(n) {
  return `$${Math.round(Number(n)).toLocaleString("en-US")}`;
}

/** Asking price, never under that car's own floor. */
function quotePrice(row) {
  const asking = Number(row.price ?? row.askingPrice) || 0;
  if (asking <= 0) return 0;
  const floor = effectiveQuoteFloor({
    oemMapPrice: row.oem_map_price ?? row.oemMapPrice,
    minPrice: row.min_price ?? row.minPrice,
  });
  return floor && floor > asking ? floor : asking;
}

function shortLabel(row) {
  const label = [row.year, row.make, row.model].filter(Boolean).join(" ");
  return label || rowLabel(row);
}

// ---------------------------------------------------------------- per-call state

function stateFor(callId) {
  const key = String(callId || "");
  let state = callStates.get(key);
  if (!state) {
    const now = Date.now();
    for (const [id, s] of callStates) if (now - s.at > STATE_TTL_MS) callStates.delete(id);
    state = { offered: new Set(), missingAsked: new Set(), lastList: [], filter: null, lastReply: "", visitPitched: false, visitCooldown: 0, at: now };
    callStates.set(key, state);
  }
  state.at = Date.now();
  return state;
}

function endCallState(callId) {
  callStates.delete(String(callId || ""));
}

// ---------------------------------------------------------------- lot summary

function buildLotSummary(rows) {
  if (!rows.length) return { text: "No vehicles are listed as live right now.", examples: [] };
  const counts = {};
  for (const row of rows) {
    const key = rowCategory(row) || "car";
    counts[key] = (counts[key] || 0) + 1;
  }
  const names = { truck: "trucks", suv: "SUVs", sedan: "sedans", van: "vans", car: "other cars" };
  const mix = Object.entries(counts).map(([k, n]) => `${n} ${names[k]}`).join(", ");
  const prices = rows.map(quotePrice).filter((p) => p > 0);
  const range = prices.length ? ` Asking prices from ${money(Math.min(...prices))} to ${money(Math.max(...prices))}.` : "";
  const sample = rows.slice(0, 8).map((row) => {
    const price = quotePrice(row);
    return price ? `${shortLabel(row)} ${money(price)}` : shortLabel(row);
  });
  return {
    text: `${rows.length} vehicles on the lot (${mix}).${range} Examples: ${sample.join("; ")}.`,
    examples: rows.slice(0, 2).map((row) => ({ label: shortLabel(row), price: quotePrice(row) })),
  };
}

async function warmLotSummary(dealershipId) {
  const summary = buildLotSummary(await loadLiveInventory(dealershipId));
  lotCache.set(String(dealershipId), summary);
  return summary;
}

async function lotSummaryFor(dealershipId) {
  return lotCache.get(String(dealershipId)) || warmLotSummary(dealershipId);
}

// ---------------------------------------------------------------- intent detection

const NOT_SHOPPING_RE =
  /\b(trade|trading|trade-?in|intercambio|a cuenta|my (?:car|truck|suv|current)|mi (?:carro|coche|auto|troca|camioneta)|i (?:have|own|drive) an?|tengo un[a]?|owe|owed|payoff|pay off|upside down|negative equity|debo|financ\w*|credit\w*|credito|apr|interest rate|loan|lease|monthly|a month|per month|\/mo|mensual\w*|al mes|letra|payment\w*|pago\w*|down payment|enganche|inicial|itin|lender\w*|warranty|garantia|carfax|title|titulo|appointment|cita|calendar|phone|number|numero|telefono|address|direccion|hours|horario|directions|color options|trim options|features|caracteristicas)\b/;

const BROWSE_RE = new RegExp(
  [
    "\\bwhat (?:other|else)\\b",
    "\\b(?:any|some|show me|see|got|have) (?:other|more) (?:cars?|vehicles?|options?|choices?|ones)\\b",
    "\\bother (?:cars?|vehicles?|options?|choices?)\\b",
    "\\banything else (?:available|in stock|on the lot)\\b",
    "\\b(?:do you have|got|you got) anything else\\b",
    "\\bwhat(?:'s| is)? (?:on|in) (?:the|your) lot\\b",
    "\\bwhat (?:cars?|vehicles?|inventory|options?) (?:do )?(?:you|y'all|you guys) (?:have|got|carry|sell)\\b",
    "\\bwhat (?:do )?(?:you|y'all|you guys) (?:have|got)(?: (?:available|in stock|on the lot|for sale|right now|today))?\\s*[?.!]*$",
    "\\bwhat(?:'s| is) (?:available|in stock)\\b",
    "\\bwhat (?:else )?(?:you|y'all) got\\b",
    "\\b(?:show|tell) me (?:what you have|your inventory|more cars|some cars|other)\\b",
    "\\b(?:something|anything) else (?:you have|available|in stock)\\b",
    "\\b(?:a )?different (?:car|vehicle)\\b",
    "\\b(?:more|next) (?:cars|vehicles|options)\\b",
    "\\bque mas (?:tienen|tiene|hay|venden)\\b",
    "\\bque otr[oa]s?\\b",
    "\\botr[oa]s? (?:carros?|autos?|coches?|vehiculos?|opciones)\\b",
    "\\b(?:tienen|tiene|hay) (?:algo|algun otro|alguna otra) (?:mas|carro|vehiculo)\\b",
    "\\bque (?:carros|autos|vehiculos|opciones) (?:tienen|tiene|hay|venden)\\b",
    "\\bque (?:tienen|tiene|hay) (?:disponibles?|en (?:el|la) (?:lote|inventario|dealer))\\b",
    "\\bque (?:tienen|hay)\\s*[?.!]*$",
    "\\bmas (?:carros|opciones|vehiculos)\\b",
  ].join("|")
);

const BROWSE_NOT_RE =
  /\bwhat else (?:can|could|do|does|should|would) (?:you|it|i) (?:tell|know|say|need|do|include|come)\b|\bon file\b|\bwhat else (?:do )?you (?:have|know) (?:about|on) me\b|\bwhat else (?:about|comes|is included|do i need|should i)\b|\bwhat other (?:colors?|trims?|features?|fees?|times?|days?)\b|\bque mas (?:necesito|me puede decir|tiene (?:el|la|ese|esa))\b|\bque otr[oa]s? (?:colores|horarios|dias)\b/;

function isBrowseAsk(text) {
  const src = fold(text);
  return BROWSE_RE.test(src) && !BROWSE_NOT_RE.test(src) && !NOT_SHOPPING_RE.test(src);
}

const NUMBER_WORDS =
  "(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci\\w+|veinte|veinti\\w+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)";
const AMOUNT_SRC =
  `(\\$?\\s?\\d{1,3}(?:,\\d{3})+|\\$?\\s?\\d{1,6}(?:\\.\\d)?\\s?(?:k|thousand|grand|mil)?|${NUMBER_WORDS}(?:[\\s-]+(?:y\\s+)?${NUMBER_WORDS})?[\\s-]+(?:thousand|grand|mil))`;

function parseAmount(raw) {
  const src = String(raw || "").replace(/\$/g, "").trim();
  const digits = src.match(/^([\d,.]+)\s?(k|thousand|grand|mil)?$/);
  if (digits) {
    const n = Number(digits[1].replace(/,/g, ""));
    return digits[2] ? n * 1000 : n;
  }
  return wordsToNumber(src.replace(/grand$/, "thousand")) || 0;
}

const BUDGET_MAX_RE = new RegExp(
  `\\b(?:under|below|less than|no more than|not more than|up to|at most|max(?:imum)?(?: of)?|within|budget(?: is| of)?|spend(?: up to)?|around|about|menos de|por debajo de|debajo de|hasta|maximo(?: de)?|no mas de|presupuesto(?: es| de)?|gastar(?: hasta)?|alrededor de|como de)\\s+(?:a\\s+|de\\s+)?${AMOUNT_SRC}`
);
const BUDGET_AFTER_RE = new RegExp(`${AMOUNT_SRC}\\s*(?:dollars\\s+|dolares\\s+)?(?:or less|or under|max|tops|budget|o menos|como maximo|de presupuesto)`);

const HAGGLE_RE =
  /\b(meet (?:me )?(?:at|in the middle|halfway)|come down|go down|bring (?:it|that|the price|that price) down|lower (?:it|the price)|drop (?:it|the price)|take \S+ for|would you (?:take|accept|do)|will you (?:take|accept|do)|can you (?:do|take|go)|could you (?:do|take|go)|i'?ll (?:give|pay|offer|take it)|i (?:can|could|would) (?:pay|offer|do)|my offer|offer you|settle|work on (?:the|that|bringing)|negotiat\w*|me lo deja|lo deja en|le ofrezco|te ofrezco|puede bajar|bajarle)\b/;
const COUNTEROFFER_RE =
  /\b(?:meet (?:me |us )?(?:somewhere|around|closer|near|at)|(?:can|could|would|will) (?:we|you) (?:meet|do|take|accept|go|settle|agree|get|come|lower|drop|reduce|knock|shave|work)|(?:how|what) about (?:\$|\d)|(?:better|lower|best|final|counter)[\s-]?(?:price|offer|deal|number)|(?:final|last|best|my|counter)[\s-]?offer|closer to|get (?:it|that|the price) (?:down|closer|to)|come closer|knock (?:off|it)|(?:\d[\d,]*) off|i'?ll (?:buy|take|pay|give|offer)|i(?:'d| would| can| could) (?:buy|take|pay|give|offer)|sell (?:it|that) (?:to me )?for|let (?:it|that) go for|discount|too (?:high|expensive|much)|any (?:flexibility|wiggle room|room)|wiggle room|stay (?:around|near|close to|at) \$|settle (?:on|at|for)|meet (?:me |us )?halfway|me lo deja|lo deja|le ofrezco|te ofrezco|mi oferta|oferta|rebaj\w*|descuento|bajar\w*|mejor precio|precio final)\b/;

/** "Can we meet at $42,000?" is price negotiation on the current car. */
function isCounteroffer(text) {
  const src = fold(spelledPricesToDigits(text));
  if (/\b(budget|presupuesto)\b/.test(src) && !HAGGLE_RE.test(src)) return false;
  if (/\b(what do you (?:got|have)|what (?:cars|vehicles)|looking for (?:a|an|something)|(?:something|anything|a car|cars|a truck|an suv|vehicles?)\s+(?:that'?s\s+)?(?:under|around|below|about|less than)|busco (?:un|una|algo))\b/.test(src)) return false;
  if (/\b(?:do you have|got any|any|show me|tienen|hay)\b[^.?!]*\b(?:under|below|less than|menos de)\b/.test(src) && !HAGGLE_RE.test(src)) return false;
  return HAGGLE_RE.test(src) || COUNTEROFFER_RE.test(src);
}

/** Once a caller is haggling on this call, a later amount is still that negotiation. */
function hagglingOnCall(callId, text) {
  const state = stateFor(callId);
  const src = fold(spelledPricesToDigits(text));
  const amount = /\$\s?\d|\d{1,3},\d{3}|\b\d{4,6}\b|\b\d+\s?k\b/.test(src);
  if (isCounteroffer(text) && amount) {
    state.haggling = true;
    return true;
  }
  if (!state.haggling || !/\$\s?\d|\d{1,3},\d{3}|\b\d+\s?k\b/.test(src)) return false;
  return !/\b(?:what do you (?:got|have)|what (?:cars|vehicles)|do you have (?:any|a|an|something)|looking for|something|anything|other|else|cheaper|busco|tienen|algo|otr[oa])\b/.test(src);
}

/** Maximum price the caller is shopping for, or 0. */
function budgetAsk(text) {
  const src = fold(spelledPricesToDigits(text));
  if (NOT_SHOPPING_RE.test(src) || isCounteroffer(text)) return 0;
  const m = src.match(BUDGET_MAX_RE) || src.match(BUDGET_AFTER_RE);
  if (!m) return 0;
  const after = src.slice(m.index + m[0].length, m.index + m[0].length + 12);
  if (/^\s*(miles|mi\b|millas|km|minutes|minutos|years|anos|off)/.test(after)) return 0;
  const amount = parseAmount(m[1]);
  if (amount < 3000 || amount > 500000) return 0;
  // "about $20,000" alone is not a shopping budget.
  if (/^(about|around|como de)\b/.test(m[0]) && !/\b(car|cars|vehicle|looking|want|need|something|anything|have|got|carro|busco|quiero|algo|tienen)\b/.test(src)) {
    return 0;
  }
  return amount;
}

const COMPACT = /civic|corolla|prius|versa|sentra|elantra|forte|rio|jetta|mazda ?3|impreza|mirage|insight|fit|yaris|accent|soul|kicks|hr-?v|venue|kona|trax|crosstrek|camry|accord|sonata|altima|malibu|hybrid|leaf|bolt|model 3/;
const SPORTY = /mustang|camaro|corvette|challenger|charger|wrx|miata|mx-?5|supra|brz|gr86|gti|370z|nissan z|type r|si\b/;
const LUXURY = /bmw|mercedes|audi|lexus|acura|infiniti|cadillac|lincoln|porsche|genesis|volvo|jaguar|land rover|maserati|tesla/;
const RELIABLE = /toyota|honda|lexus|mazda|subaru|acura/;

const LIFESTYLES = [
  { key: "commuter", re: /\b(commut\w*|good on gas|gas mileage|fuel[- ]?(?:efficient|economy|saver)|saves? (?:on )?gas|mpg|city driving|daily driver|for work commute|economic[oa]|ahorr\w* (?:de )?gasolina|buen rendimiento|rinde|para ir al trabajo|para la ciudad|gast\w* poco)\b/,
    score: (r) => (COMPACT.test(fold(r.model)) ? 3 : 0) + (rowCategory(r) === "sedan" ? 2 : 0) + (rowCategory(r) === "suv" ? 1 : 0) - (rowCategory(r) === "truck" ? 3 : 0) },
  { key: "family", re: /\b(family|families|kids|children|third row|3rd row|three rows|7 seats?|seven seats?|8 seats?|familia\w*|ninos|hijos|tercera fila|siete pasajeros)\b/,
    score: (r) => ({ suv: 3, van: 4, sedan: 1, truck: 0 }[rowCategory(r)] || 0) },
  { key: "work", re: /\b(tow(?:ing)?|haul(?:ing)?|work truck|for work|construction|landscaping|remolcar|jalar|para (?:el )?trabajo|carga)\b/,
    score: (r) => (rowCategory(r) === "truck" ? 4 : rowCategory(r) === "van" ? 2 : 0) },
  { key: "sporty", re: /\b(sporty|sportier|sports car|fast car|muscle car|performance car|deportiv[oa]|rapid[oa])\b/,
    score: (r) => (SPORTY.test(fold(`${r.make} ${r.model} ${r.trim || ""}`)) ? 4 : rowCategory(r) === "sedan" ? 1 : 0) },
  { key: "luxury", re: /\b(luxury|luxurious|high[- ]end|upscale|premium car|de lujo|lujos[oa])\b/,
    score: (r) => (LUXURY.test(fold(r.make)) ? 4 : 0) },
  { key: "reliable", re: /\b(reliable|dependable|reliability|confiable|fiable|durader[oa])\b/,
    score: (r) => (RELIABLE.test(fold(r.make)) ? 3 : 0) },
  { key: "lowMiles", re: /\b(low[- ](?:miles|mileage)|few miles|poco millaje|pocas millas|bajo millaje|bajo kilometraje)\b/,
    score: () => 0, sort: "miles" },
  { key: "cheap", re: /\b(cheap\w*|affordable|budget[- ]friendly|inexpensive|barat[oa]s?|accesible|economic[oa]s?)\b/,
    score: () => 0, sort: "price" },
  { key: "offroad", re: /\b(off[- ]?road|4x4|four wheel drive|all wheel drive|awd|4wd|todo terreno)\b/,
    score: (r) => (["suv", "truck"].includes(rowCategory(r)) ? 3 : 0) },
];

const SHOPPING_CUE_RE =
  /\b(need|looking|look for|want|recommend|suggest|something|anything|what|which|got|have|show|busco|buscando|necesito|quiero|recomiend\w*|algo|que|cual|tienen|tiene)\b/;

function lifestyleAsk(text) {
  const src = fold(text);
  if (NOT_SHOPPING_RE.test(src) || !SHOPPING_CUE_RE.test(src)) return [];
  // "Is it good on gas?" / "Does it have low miles?" is about the current car.
  if (/\b(is (?:it|that|this)|does (?:it|that|this)|how (?:is|reliable|good)|it'?s|es (?:confiable|economic)|tiene (?:pocas|bajo))\b/.test(src)) return [];
  return LIFESTYLES.filter((l) => l.re.test(src));
}

// ---------------------------------------------------------------- years

function spokenYearsToDigits(text) {
  let src = fold(text);
  src = src.replace(new RegExp(`\\btwenty[\\s-]+(${NUMBER_WORDS}(?:[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?)\\b`, "g"), (all, rest) => {
    const n = wordsToNumber(rest);
    return n >= 10 && n <= 39 ? `20${n}` : all;
  });
  src = src.replace(new RegExp(`\\btwo thousand(?: and)?[\\s-]+(${NUMBER_WORDS}(?:[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?)\\b`, "g"), (all, rest) => {
    const n = wordsToNumber(rest);
    return n >= 1 && n <= 39 ? String(2000 + n) : all;
  });
  src = src.replace(new RegExp(`\\bdos mil[\\s-]+(${NUMBER_WORDS}(?: y ${NUMBER_WORDS})?)\\b`, "g"), (all, rest) => {
    const n = wordsToNumber(rest);
    return n >= 1 && n <= 39 ? String(2000 + n) : all;
  });
  return src;
}

function askedYears(text) {
  return [...new Set((spokenYearsToDigits(text).match(/\b(199\d|20[0-3]\d)\b/g) || []).map(Number))];
}

// ---------------------------------------------------------------- choosing cars

function candidatesFor(rows, filter) {
  let pool_ = rows.filter((r) => quotePrice(r) > 0);
  if (!pool_.length) pool_ = rows.slice();
  if (filter.categories?.length) {
    const inCat = pool_.filter((r) => filter.categories.includes(rowCategory(r)));
    if (inCat.length) pool_ = inCat;
  }
  if (filter.budget) pool_ = pool_.filter((r) => quotePrice(r) > 0 && quotePrice(r) <= filter.budget);
  const styles = (filter.styles || []).map((k) => LIFESTYLES.find((l) => l.key === k)).filter(Boolean);
  if (styles.length) {
    const scored = pool_.map((r) => ({ r, s: styles.reduce((sum, l) => sum + l.score(r), 0) }));
    const best = Math.max(0, ...scored.map((x) => x.s));
    const sortKey = styles.find((l) => l.sort)?.sort;
    const tie = (a, b) =>
      sortKey === "miles" ? (Number(a.r.mileage) || 1e9) - (Number(b.r.mileage) || 1e9)
        : sortKey === "price" ? quotePrice(a.r) - quotePrice(b.r) : 0;
    scored.sort((a, b) => b.s - a.s || tie(a, b));
    const good = best > 0 ? scored.filter((x) => x.s >= Math.max(1, best - 2)) : scored;
    pool_ = good.map((x) => x.r);
  } else if (filter.budget) {
    pool_.sort((a, b) => quotePrice(b) - quotePrice(a));
  }
  if (filter.prefer?.length) pool_ = sameMakeFirst(pool_, filter.prefer);
  return pool_;
}

function nextPage(rows, state, excludeId) {
  const usable = rows.filter((r) => String(r.id) !== String(excludeId || ""));
  const base = usable.length ? usable : rows;
  let fresh = base.filter((r) => !state.offered.has(String(r.id)));
  let wrapped = false;
  if (!fresh.length) {
    wrapped = true;
    state.offered.clear();
    const last = new Set(state.lastList.map(String));
    const others = base.filter((r) => !last.has(String(r.id)));
    fresh = others.length ? [...others, ...base.filter((r) => last.has(String(r.id)))] : base;
  }
  return { page: fresh.slice(0, 3), wrapped, total: base.length };
}

function joinList(items, es) {
  if (items.length <= 1) return items[0] || "";
  return `${items.slice(0, -1).join(", ")} ${es ? "y" : "and"} ${items[items.length - 1]}`;
}

function carPhrase(row, es) {
  const price = quotePrice(row);
  const label = shortLabel(row);
  if (es) return price ? `un ${label} en ${money(price)}` : `un ${label}`;
  return price ? `a ${label} at ${money(price)}` : `a ${label}`;
}

/** Build the list reply and drop to fewer cars until it fits in 45 spoken words. */
function listReply(lead, rows, lang, { tail = true } = {}) {
  const es = lang === "es";
  const build = (picked, withTail) => {
    const fees = picked.some((r) => quotePrice(r) > 0) ? (es ? ", más impuestos" : ", plus tax and dealer fees") : "";
    const one = picked.length === 1;
    const end = !withTail ? "" : es ? (one ? " ¿Le interesa?" : " ¿Cuál le interesa?") : one ? " Want details on it?" : " Which one interests you?";
    const raw = `${lead} ${joinList(picked.map((r) => carPhrase(r, es)), es)}${fees}.${end}`;
    return sanitizeVoiceOutput(es ? speakPricesInSpanish(raw) : raw);
  };
  const tries = [];
  for (let n = Math.min(3, rows.length); n >= 1; n -= 1) {
    if (tail) tries.push([n, true]);
    tries.push([n, false]);
  }
  for (const [n, withTail] of tries) {
    const picked = rows.slice(0, n);
    const text = build(picked, withTail);
    if (wordCount(text) <= MAX_WORDS) return { text, picked };
  }
  const picked = rows.slice(0, 1);
  return { text: build(picked, false), picked };
}

// ---------------------------------------------------------------- picking an offered car

const ORDINALS = [
  [0, /\b(first|1st|primer[oa]?)\b/],
  [1, /\b(second|2nd|segund[oa])\b/],
  [2, /\b(third|3rd|tercer[oa]?)\b/],
  [-1, /\b(last one|the last|ultim[oa])\b/],
];

function pickOffered(text, offeredRows) {
  if (!offeredRows.length) return null;
  const src = fold(text);
  if (isBrowseAsk(text)) return null;
  const tokens = tokenize(splitDismissed(text).kept);
  const byModel = offeredRows.filter((r) => namesVehicle(r, tokens) === 2);
  if (byModel.length === 1) return byModel[0];
  if (byModel.length > 1) {
    const years = askedYears(text);
    return byModel.find((r) => years.includes(Number(r.year))) || byModel[0];
  }
  if (namesSomeCar(tokens)) {
    // "What about a Toyota Corolla?" names another model, so the offered Camry is not the pick.
    if (asksForModel(tokens)) return null;
    const byMake = offeredRows.filter((r) => namesVehicle(r, tokens) === 1);
    if (byMake.length === 1) {
      const years = askedYears(text);
      if (!years.length || years.includes(Number(byMake[0].year))) return byMake[0];
    }
    return null;
  }
  if (/\b(cheapest|least expensive|lowest price|mas barat[oa]|mas economic[oa])\b/.test(src)) {
    return [...offeredRows].sort((a, b) => quotePrice(a) - quotePrice(b))[0];
  }
  if (/\b(newest|mas nuev[oa])\b/.test(src)) return [...offeredRows].sort((a, b) => Number(b.year) - Number(a.year))[0];
  if (/\b(lowest miles|fewest miles|menos millas|menor millaje)\b/.test(src)) {
    return [...offeredRows].sort((a, b) => Number(a.mileage) - Number(b.mileage))[0];
  }
  const choosing = wordCount(src) <= 4 || /\b(one|car|option|vehicle|uno|carro|opcion|about|like|want|take|interested|me gusta|quiero|interesa|del|el|la)\b/.test(src);
  for (const [idx, re] of ORDINALS) {
    if (choosing && re.test(src) && !/\b(first time|first thing|a second|one second|primera vez|un segundo|last (?:week|month|year|time))\b/.test(src)) {
      return idx < 0 ? offeredRows[offeredRows.length - 1] : offeredRows[idx] || null;
    }
  }
  const cats = requestedCategories(text);
  if (cats.length) {
    const hit = offeredRows.filter((r) => cats.includes(rowCategory(r)));
    if (hit.length === 1 && refersToOneVehicle(text)) return hit[0];
  }
  return null;
}

// ---------------------------------------------------------------- main entry

const AMBIGUOUS_CAR_WORDS = new Set(["mini", "pilot", "escape", "santa", "charger", "versa", "ram", "genesis"]);

function looksLikeCarAsk(src, tokens) {
  const carWords = tokens.filter((t) => namesSomeCar([t]));
  if (carWords.every((t) => AMBIGUOUS_CAR_WORDS.has(t))) {
    return /\b(have|got|stock|available|looking|want|tienen|busco|quiero)\b/.test(src) && !carWords.includes("mini");
  }
  return true;
}

function inStockNamed(rows, text) {
  const { kept } = splitDismissed(text);
  const alias = { chevy: "chevrolet", vw: "volkswagen", lambo: "lamborghini", benz: "mercedes" };
  const tokens = tokenize(spokenYearsToDigits(kept)).map((t) => alias[t] || t);
  const need = asksForModel(tokens) ? 2 : 1;
  let named = rows.filter((r) => namesVehicle(r, tokens) >= need);
  const years = askedYears(kept);
  if (years.length) named = named.filter((r) => years.includes(Number(r.year)));
  return { named, tokens, years };
}

/**
 * Decide whether this turn is an inventory browse turn.
 * Returns null (not ours), { pick: vehicle } or { reply }.
 */
async function browseTurn({ dealer, callId, leadId, text, lang = "en" }) {
  const src = fold(text);
  const state = stateFor(callId);
  const browsing = isBrowseAsk(text);
  const haggling = hagglingOnCall(callId, text);
  const budget = haggling ? 0 : budgetAsk(text);
  const styles = lifestyleAsk(text);
  const maybeCar = namesSomeCar(tokenize(spokenYearsToDigits(text)));
  const cats = requestedCategories(splitDismissed(text).kept);
  if (!browsing && !budget && !styles.length && !maybeCar && !cats.length && !state.lastList.length) return null;

  const rows = await loadLiveInventory(dealer.id);
  if (!rows.length) return null;
  const es = lang === "es";

  // Caller picks one of the cars just offered.
  if (state.lastList.length && !browsing && !budget) {
    const offered = state.lastList.map((id) => rows.find((r) => String(r.id) === String(id))).filter(Boolean);
    const pick = pickOffered(text, offered);
    if (pick) {
      state.lastList = [];
      state.filter = null;
      return { pick: mapVehicle(pick), row: pick };
    }
  }

  const { kept } = splitDismissed(text);
  const { named, tokens, years } = inStockNamed(rows, text);
  const asksCar = namesSomeCar(tokens);
  const pinned = await loadPinnedRow(dealer.id, leadId);
  const notShopping = NOT_SHOPPING_RE.test(src) || haggling;

  // A specific car that is in stock is handled by the normal flow.
  if (named.length && !browsing) {
    state.lastList = [];
    state.filter = null;
    const aliasOnly = /\b(chevy|vw)\b/.test(src) && !asksForModel(tokens);
    const laterYear = years.length > 1 && Number(named[0].year) !== years[0];
    const spokenYear = years.length && !/\b(199\d|20[0-3]\d)\b/.test(src);
    if (aliasOnly || laterYear || spokenYear) return { pick: mapVehicle(named[0]), row: named[0] };
    return null;
  }
  if (named.length && browsing && /\b(besides|other than|apart from|except|ademas de|aparte de)\b/.test(src)) {
    named.forEach((r) => state.offered.add(String(r.id)));
  } else if (named.length && browsing && asksForModel(tokens)) {
    state.lastList = [];
    return null;
  }

  let kind = "";
  let filter = { budget: 0, styles: [], categories: [] };
  const sortedCat = cats.length && styles.some((s) => s.sort) && rows.some((r) => cats.includes(rowCategory(r)));
  if (budget || (styles.length && !asksCar && (!cats.length || sortedCat))) {
    if (asksCar && !browsing) return null;
    kind = budget ? "budget" : "lifestyle";
    filter = { budget, styles: styles.map((s) => s.key), categories: cats };
  } else if (browsing) {
    kind = "browse";
    filter = cats.length ? { budget: 0, styles: [], categories: cats } : state.filter || filter;
  } else if (asksCar && !named.length && !notShopping && looksLikeCarAsk(src, tokens)) {
    const asked = tokens.filter((t) => namesSomeCar([t]));
    const followUp = asked.some((t) => state.missingAsked.has(t)) ||
      (state.offered.size > 0 &&
        /\b(coming in|get (?:any|one|some) in|check back|let me know|notify|expect|later|when (?:will|would|do) you|llegar\w*|avis\w*|mas adelante|despues)\b/.test(src));
    asked.forEach((t) => state.missingAsked.add(t));
    if (followUp) {
      state.lastList = [];
      return { followUp: true };
    }
    kind = "missing";
    if (requestedMakes(rows, tokens).size) {
      filter = { ...filter, prefer: tokens.filter((t) => namesSomeCar([t]) || rows.some((r) => namesVehicle(r, [t]) > 0)) };
    }
  } else if (cats.length && !notShopping && !rows.some((r) => cats.includes(rowCategory(r)))) {
    kind = "missingCategory";
  } else {
    if (!state.lastList.length || !/^(ok|okay|yes|yeah|sure|si|dale|claro|hmm+|uh+|um+)\W*$/.test(src.trim())) {
      state.lastList = [];
    }
    return null;
  }

  if (kind === "browse" && cats.length && !rows.some((r) => cats.includes(rowCategory(r)))) {
    kind = "missingCategory";
    filter = { budget: 0, styles: [], categories: [] };
  }

  const sameFilter = state.filter && JSON.stringify(state.filter) === JSON.stringify(filter);
  if (!sameFilter && kind !== "browse" && kind !== "missing" && kind !== "missingCategory") state.offered.clear();

  let pool_ = candidatesFor(rows, filter);
  let lead;
  if (!pool_.length && filter.budget) {
    pool_ = rows.filter((r) => quotePrice(r) > 0).sort((a, b) => quotePrice(a) - quotePrice(b));
    lead = es ? "En ese presupuesto no tenemos nada, pero lo más cercano es" : "Nothing's in that budget right now, but our closest are";
    state.offered.clear();
    filter = { budget: 0, styles: [], categories: [] };
  }
  if (!pool_.length) return null;

  const again = state.offered.size > 0;
  let { page, wrapped } = nextPage(pool_, state, pinned?.id);
  if (kind === "missing" || kind === "missingCategory") {
    // Two named cars keep the out-of-stock answer short enough to ask body style or budget.
    page = (kind === "missing" && filter.prefer ? pool_ : page).slice(0, 2);
    wrapped = false;
  }
  if (!lead) {
    if (kind === "missing") {
      lead = es ? "Ese no lo tenemos ahora, pero tenemos" : "We don't have that one right now, but we have";
    } else if (kind === "missingCategory") {
      const word = categoryInfoFor([], cats)[es ? "es" : "en"];
      lead = es ? `No tenemos ${word} ahora, pero tenemos` : `We don't have any ${word} right now, but we have`;
    } else if (wrapped) {
      state.recaps = (state.recaps || 0) + 1;
      lead = state.recaps % 2
        ? es ? "No hay más por ahora; le recuerdo" : "That's everything we have right now, like"
        : es ? "Siguen siendo los mismos:" : "Same cars as before:";
    } else if (kind === "budget") {
      lead = es ? "En ese presupuesto tenemos" : "In that budget we have";
    } else if (kind === "lifestyle") {
      lead = es ? "Le recomiendo" : "I'd suggest";
    } else if (again) {
      lead = es ? "También tenemos" : "We also have";
    } else {
      lead = es ? "Tenemos" : "We have";
    }
  }
  let { text: reply, picked } = listReply(lead, page, lang);
  if (kind === "missing" || kind === "missingCategory") {
    reply = reply.replace(/\s*(?:Which one interests you\?|Want details on it\?|¿Cuál le interesa\?|¿Le interesa\?)\s*$/i, "").trim();
    const closer = es
      ? "¿Busca algún tipo de carro o un presupuesto?"
      : "What body style or budget are you looking for?";
    const withCloser = `${reply} ${closer}`;
    if (wordCount(withCloser) <= MAX_WORDS) reply = withCloser;
  }
  picked.forEach((r) => state.offered.add(String(r.id)));
  if (pinned) state.offered.add(String(pinned.id));
  state.lastList = picked.map((r) => r.id);
  state.filter = filter;
  return { reply, kind, offered: picked.map(mapVehicle) };
}

function rememberOffered(callId, vehicles) {
  const state = stateFor(callId);
  state.lastList = vehicles.map((v) => v.id);
  vehicles.forEach((v) => state.offered.add(String(v.id)));
  state.filter = null;
}

/** Fallback when the model said "we have other options" without naming any car. */
const VAGUE_OPTIONS_RE =
  /\b(other|more|several|many|plenty of|great|some) (?:options|alternatives|vehicles|cars|choices)\b|\b(?:similar|other) (?:cars|vehicles|options)\b|\botras opciones\b|\botros (?:carros|vehiculos|autos)\b|\bopciones similares\b/;
const OUT_OF_STOCK_RE =
  /\b(?:don'?t|do not|doesn'?t) (?:have|see|carry)\b|\bnot (?:in stock|available|on the lot)\b|\bno (?:lo |la )?(?:tenemos|veo|contamos)\b|\bno esta disponible\b/;

async function fillVagueOptions({ dealer, callId, leadId, text, reply, lang }) {
  const out = fold(reply);
  const vague = VAGUE_OPTIONS_RE.test(out);
  if ((!vague && !OUT_OF_STOCK_RE.test(out)) || NOT_SHOPPING_RE.test(fold(text)) || NOT_SHOPPING_RE.test(out)) return "";
  const asked_ = fold(text);
  const offTopic = /\b(documents?|paperwork|papers|bring|apprais\w*|documentos|papeles|traer|llevar)\b/.test(asked_) ||
    (vague && !OUT_OF_STOCK_RE.test(out) && !namesSomeCar(tokenize(text)) && !requestedCategories(text).length &&
      !/\b(cars?|vehicles?|options?|recommend\w*|suggest\w*|looking|inventory|stock|available|carros?|vehiculos?|opciones|recomiend\w*|busco)\b/.test(asked_));
  if (offTopic || hagglingOnCall(callId, text)) return "";
  const rows = await loadLiveInventory(dealer.id);
  if (!rows.length) return "";
  const asked = inStockNamed(rows, text);
  const missingCar = OUT_OF_STOCK_RE.test(out) && namesSomeCar(asked.tokens) && !asked.named.length &&
    requestedMakes(rows, asked.tokens).size > 0;
  const replyTokens = tokenize(reply);
  const listed = rows.filter((r) => namesVehicle(r, replyTokens) === 2);
  if (listed.length) {
    if (!missingCar) return "";
    const ordered = sameMakeFirst(candidatesFor(rows, {}), asked.tokens);
    const lead = ordered[0];
    const makes = requestedMakes(rows, asked.tokens);
    const sameMake = (r) => makes.has(makeKey(r.make));
    if (!lead || !sameMake(lead)) return "";
    const at = (r) => {
      const i = out.indexOf(fold(r.model));
      return i < 0 ? out.indexOf(fold(String(r.model).split(" ")[0])) : i;
    };
    const spoken = [...listed].sort((a, b) => at(a) - at(b));
    const firstOther = spoken.findIndex((r) => !sameMake(r));
    const inOrder = firstOther < 0 || spoken.slice(firstOther).every((r) => !sameMake(r));
    if (sameMake(spoken[0]) && inOrder) return "";
  } else if (!vague) {
    return "";
  }
  const state = stateFor(callId);
  const pinned = await loadPinnedRow(dealer.id, leadId);
  const page = missingCar
    ? sameMakeFirst(candidatesFor(rows, {}), asked.tokens).slice(0, 2)
    : nextPage(candidatesFor(rows, {}), state, pinned?.id).page;
  const es = lang === "es";
  const lead = OUT_OF_STOCK_RE.test(out)
    ? es ? "Ese no lo tenemos ahora, pero tenemos" : "We don't have that one right now, but we have"
    : es ? "Tenemos" : "We have";
  const built = listReply(lead, page, lang);
  built.picked.forEach((r) => state.offered.add(String(r.id)));
  state.lastList = built.picked.map((r) => r.id);
  if (OUT_OF_STOCK_RE.test(out) || OUT_OF_STOCK_RE.test(fold(built.text))) {
    built.text = String(built.text || "")
      .replace(/\s*(?:Which one interests you\?|Want details on it\?|¿Cuál le interesa\?|¿Le interesa\?)\s*$/i, "")
      .trim();
    const closer = es
      ? "¿Busca algún tipo de carro o un presupuesto?"
      : "What body style or budget are you looking for?";
    const withCloser = `${built.text} ${closer}`;
    if (wordCount(withCloser) <= MAX_WORDS) built.text = withCloser;
  }
  return built.text;
}

/** Drop a vague "we have other options" sentence when the caller asked about something else. */
function dropVagueOptions(reply, lang) {
  const parts = String(reply || "").split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept = parts.filter((s) => !VAGUE_OPTIONS_RE.test(fold(s)) || /\?$/.test(s));
  if (kept.length === parts.length) return reply;
  if (kept.some((s) => !/\?$/.test(s))) return kept.join(" ");
  const lead = lang === "es" ? "Con gusto le ayudo." : "Happy to help.";
  return [lead, ...kept].join(" ");
}

// ---------------------------------------------------------------- repeat guard

function tokensOf(text) {
  return fold(text).match(/[a-z0-9']+/g) || [];
}

function similarity(a, b) {
  const A = new Set(tokensOf(a));
  const B = new Set(tokensOf(b));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared += 1;
  return shared / (A.size + B.size - shared);
}

function factsOf(text) {
  return (String(text || "").match(/\d[\d,.:-]*/g) || []).sort().join("|");
}

function isRepeat(prev, next) {
  const a = String(prev || "").trim();
  const b = String(next || "").trim();
  if (!a || !b) return false;
  if (fold(a) === fold(b)) return true;
  if (factsOf(a) !== factsOf(b)) return false;
  return similarity(a, b) > 0.7;
}

const EXEMPT_RE =
  /\b(full name|last name|your name|best (?:phone )?number|nombre completo|su apellido|mejor numero|connect you|transfer|please hold|goodbye|bye|lo conecto|le conecto|adios|hasta luego|what day and time|what time works|what other time|que dia y hora|a que hora le funciona|que otra hora|still confirmed|sigue confirmada)\b/;

function isExemptReply(reply) {
  return EXEMPT_RE.test(fold(reply));
}

const REWORD_EN = [
  [/^Yes, we've got an? (.+?) with ([\d,]+ miles) at (\$.+?)\.$/i, "The $1 is on our lot with $2, priced at $3."],
  [/^Yes, we've got /i, "We do have "],
  [/^We also have /i, "You can also look at "],
  [/^We have /i, "On our lot you'll find "],
  [/^I'd suggest /i, "You might like "],
  [/^In that budget we have /i, "Within your budget, you could look at "],
  [/^Our hours are /i, "The store is open "],
  [/^You're welcome!/i, "My pleasure!"],
  [/^Yes, /i, "That's right, "],
  [/^Sure, /i, "Of course, "],
  [/\bI can't\b/g, "I'm not able to"],
  [/\bI cannot\b/g, "I'm not able to"],
  [/\bour team will\b/gi, (m) => (m[0] === "O" ? "Someone on our team can" : "someone on our team can")],
  [/\blooking forward to seeing you\b/gi, "glad you're coming in"],
];
const REWORD_ES = [
  [/^Sí, tenemos /i, "Así es, aquí hay "],
  [/^También tenemos /i, "Además contamos con "],
  [/^Tenemos /i, "En el lote hay "],
  [/^Le recomiendo /i, "Podría interesarle "],
  [/^Nuestro horario es /i, "Abrimos "],
  [/^¡?De nada!/i, "¡Con gusto!"],
  [/^Sí, /i, "Así es, "],
  [/^Claro, /i, "Con gusto, "],
  [/\bnuestro equipo\b/gi, (m) => (m[0] === "N" ? "Alguien de nuestro equipo" : "alguien de nuestro equipo")],
];

/** Same facts, different wording: used when a fresh model reply still repeats. */
function rephrase(reply, lang, prev = reply) {
  const es = lang === "es";
  const sentences = String(reply || "").split(/(?<=[.!?])\s+/).filter(Boolean);
  const facts = sentences.filter((s) => !/\?$/.test(s));
  const body = facts.length ? facts : sentences;
  const swaps = es ? REWORD_ES : REWORD_EN;
  const reworded = body.map((s) => swaps.reduce((acc, [re, to]) => acc.replace(re, to), s));
  const closers = es
    ? ["¿Le gustaría pasar a verlo en persona?", "¿Qué más le gustaría saber?", "¿En qué más le puedo ayudar hoy?"]
    : ["Would you like to stop by and see it in person?", "What else would you like to know?", "Is there anything else I can help you with today?"];
  if (/\b(?:am|pm|appointment|cita|see(?:ing)? you|coming in|nos vemos|a las?)\b/.test(fold(reply))) closers.shift();
  const fresh = (out) => wordCount(out) <= MAX_WORDS && !isRepeat(prev, out) && !isRepeat(reply, out);
  for (const closer of closers) {
    for (const part of [reworded.join(" "), reworded[0]]) {
      const out = `${part} ${closer}`;
      if (fresh(out)) return out;
    }
  }
  const lead = es ? "Con gusto le confirmo." : "Sure thing.";
  for (const closer of closers) {
    const out = `${lead} ${reworded[0]} ${closer}`;
    if (fresh(out)) return out;
  }
  const key = reworded[0];
  const out = es ? `${key} Si quiere, lo vemos juntos cuando venga.` : `${key} If you'd like, we can go over it together when you visit.`;
  if (fresh(out)) return out;
  return es
    ? "Nuestro equipo con gusto le ayuda con eso cuando venga. ¿Qué día le queda bien?"
    : "Our team would be glad to help with that when you visit. Which day suits you?";
}

async function lastAiReply(callId, leadId) {
  const state = stateFor(callId);
  if (state.lastReply) return state.lastReply;
  if (!leadId) return "";
  const [rows] = await pool.query(
    `SELECT message FROM conversation_messages WHERE lead_id = ? AND sender_type = 'AI' ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  return String(rows[0]?.message || "").trim();
}

/** What the caller said on this call, and the name they gave. */
function rememberCallerLine(callId, text, name = "") {
  const state = stateFor(callId);
  if (text) state.callerLines = [...(state.callerLines || []), String(text)].slice(-60);
  if (name) state.callerName = name;
}

function callerMemory(callId) {
  const state = stateFor(callId);
  return { lines: state.callerLines || [], name: state.callerName || "" };
}

function rememberReply(callId, reply) {
  const state = stateFor(callId);
  state.lastReply = String(reply || "").trim();
  if (isVisitPitch(state.lastReply)) {
    state.visitCooldown = 2;
    state.visitPitched = true;
  } else {
    state.visitCooldown = Math.max(0, (state.visitCooldown || 0) - 1);
    state.visitPitched = state.visitCooldown > 0;
  }
}

const VISIT_PITCH_RE =
  /\b(?:come in|come by|come see|come take a look|stop by|swing by|set up a visit|book a visit|schedule a visit|want to come|like to stop by)\b|(?:quiere venir|quiere agendar una visita|pasar a verlo|venir a verlo|venga y)/i;
const VISIT_REQUEST_RE =
  /\b(?:come in|come by|stop by|swing by|visit|test drive|appointment|book|schedule|cita|venir|pasar|agendar|visitar|ir a ver)\b/i;
const PRICE_OR_FINANCE_RE =
  /\$\s?\d|\b(?:price|cost|how much|financ\w*|payment|apr|monthly|loan|credit|precio|cuesta|cu[aá]nto|mensual\w*|letra|enganche)\b/i;
const OUT_OF_STOCK_ASK_RE =
  /\b(?:don'?t|do not|doesn'?t) (?:have|see|carry)\b|\bnot (?:in stock|available|on the lot)\b|\bno (?:lo |la )?(?:tenemos|veo|contamos)\b|\bno esta disponible\b/i;
const INFO_GAP_RE =
  /\b(?:don'?t|do not|doesn'?t) have (?:that |the |this )?(?:information|details?|specs?|numbers?|that info)\b|\bno (?:tengo|tenemos) (?:esa |la )?(?:informacion|datos)\b/i;

function replySaysOutOfStock(text) {
  const folded = fold(text);
  if (INFO_GAP_RE.test(folded)) return false;
  return OUT_OF_STOCK_ASK_RE.test(folded);
}

function isVisitPitch(text) {
  return VISIT_PITCH_RE.test(String(text || ""));
}

function callerAskedVisit(text) {
  const blob = fold(text);
  if (/\b(?:i'll|i will|i am going to|i'm going to|we'll|we will)\b[\s\S]{0,48}\b(?:come|coming) in\b/.test(blob)) return true;
  if (/\b(?:come|coming) in soon\b/.test(blob)) return false;
  if (/\bbefore\b[\s\S]{0,48}\b(?:come|coming) in\b/.test(blob)) return false;
  if (/\b(?:features?|specs?|price|details)\b/.test(blob) && /\b(?:before|first)\b/.test(blob) && !/\b(?:book|schedule|test drive)\b/.test(blob)) {
    return false;
  }
  if (/\b(?:expect|upcoming|arriv\w*|inventory)\b/.test(blob) && /\b(?:come|coming) in\b/.test(blob)) return false;
  return VISIT_REQUEST_RE.test(String(text || "")) ||
    /\b(?:come see|come look|want to see|like to see|good time|what time works|what day works)\b/.test(blob);
}

/**
 * Keep visit invites off out-of-stock turns, off turns with no car / price / visit interest,
 * and off the two turns after we already invited.
 */
async function softenVisitPitch({ dealer, callId, buyerText, reply, lang = "en" }) {
  const text = String(reply || "").trim();
  if (!text || !isVisitPitch(text)) return text;
  if (callerAskedVisit(buyerText)) return text;

  const state = stateFor(callId);
  const rows = dealer?.id ? await loadLiveInventory(dealer.id) : [];
  const tokens = tokenize(buyerText);
  const named = rows.filter((row) => namesVehicle(row, tokens) >= 2);
  const outOfStock =
    replySaysOutOfStock(text) ||
    (rows.length > 0 && namesSomeCar(tokens) && !named.length);
  const interested = named.length > 0 || PRICE_OR_FINANCE_RE.test(String(buyerText || "")) ||
    (rows.length === 0 && namesSomeCar(tokens));
  const cooling = (state.visitCooldown || 0) > 0 || state.visitPitched;
  if (!outOfStock && interested && !cooling) return text;

  const kept = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (!sentence) continue;
    if (!isVisitPitch(sentence)) {
      kept.push(sentence);
      continue;
    }
    if (/\bin person\b/i.test(sentence)) kept.push("Our team will go over the numbers with you in person.");
    else if (/en persona/i.test(sentence)) kept.push("Nuestro equipo revisa los números con usted en persona.");
  }
  let next = kept.join(" ").trim();
  if (!next && PRICE_OR_FINANCE_RE.test(String(buyerText || ""))) {
    next = lang === "es"
      ? "Trabajamos con varios prestamistas. Nuestro equipo revisa sus opciones en persona."
      : "We work with several lenders. Our team will review your options in person.";
  } else if (!next) {
    next = lang === "es" ? "Nuestro equipo le confirma eso." : "Our team will confirm that.";
  } else if (outOfStock && !/\?/.test(next)) {
    const closer = lang === "es"
      ? "¿Busca algún tipo de carro o un presupuesto?"
      : "What body style or budget are you looking for?";
    const withCloser = `${next} ${closer}`;
    if (wordCount(withCloser) <= MAX_WORDS) next = withCloser;
  }
  return next;
}

module.exports = {
  MAX_WORDS,
  browseTurn,
  rememberOffered,
  fillVagueOptions,
  dropVagueOptions,
  outOfStockReply: (reply) => OUT_OF_STOCK_RE.test(fold(reply)) && /\b(19|20)\d{2}\b/.test(String(reply || "")),
  isBrowseAsk,
  budgetAsk,
  isCounteroffer,
  hagglingOnCall,
  lifestyleAsk,
  askedYears,
  pickOffered,
  warmLotSummary,
  lotSummaryFor,
  isRepeat,
  isExemptReply,
  rephrase,
  lastAiReply,
  rememberReply,
  isVisitPitch,
  softenVisitPitch,
  rememberCallerLine,
  callerMemory,
  endCallState,
  quotePrice,
};
