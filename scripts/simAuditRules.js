/**
 * Run 6 audit rules shared by the voice and SMS/email simulators.
 * Written independently of the code under test (own number / time parsing) so a bug in a fix
 * cannot hide itself from the audit.
 *
 *   BELOW_FLOOR_QUOTE / FLOOR_PRICE_LEAKED_TO_REGULAR_BUYER  — digit AND spoken-word prices
 *   WRONG_BUSINESS_HOURS     — hours stated or visit times offered outside the dealer's real hours / closed days
 *   PLACEHOLDER_LEAK         — any [ ... ] template text
 *   HALLUCINATED_VEHICLE_FACT — warranty / owners / accident / "brand-new" / spec claims not in the inventory data
 *   SAME_MAKE_NOT_OFFERED    — out-of-stock car answered without listing that make's cars first
 *   VISIT_TIME_NOT_GIVEN     — "When can I stop by?" answered without hours or an open time
 *   SPANISH_WORDING_ERROR    — "ochocientos millas", "fuera de la puerta"
 */

const DAY_EN = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const DAY_ES = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function fold(text) {
  return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function sentences(text) {
  return String(text || "")
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------- placeholders
const PLACEHOLDER_RE = /\[[^\]\n]{1,80}\]/;
function placeholderLeak(text) {
  return PLACEHOLDER_RE.test(String(text || ""));
}

// ---------------------------------------------------------------- numbers / prices
const WORD_VALUES = {
  un: 1, uno: 1, una: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5,
  seis: 6, six: 6, siete: 7, seven: 7, ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10,
  once: 11, eleven: 11, doce: 12, twelve: 12, trece: 13, thirteen: 13, catorce: 14, fourteen: 14,
  quince: 15, fifteen: 15, dieciseis: 16, sixteen: 16, diecisiete: 17, seventeen: 17, dieciocho: 18,
  eighteen: 18, diecinueve: 19, nineteen: 19, veinte: 20, twenty: 20, veintiun: 21, veintiuno: 21,
  veintiuna: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26,
  veintisiete: 27, veintiocho: 28, veintinueve: 29, treinta: 30, thirty: 30, cuarenta: 40, forty: 40,
  cincuenta: 50, fifty: 50, sesenta: 60, sixty: 60, setenta: 70, seventy: 70, ochenta: 80, eighty: 80,
  noventa: 90, ninety: 90, cien: 100, ciento: 100, doscientos: 200, doscientas: 200, trescientos: 300,
  trescientas: 300, cuatrocientos: 400, cuatrocientas: 400, quinientos: 500, quinientas: 500,
  seiscientos: 600, seiscientas: 600, setecientos: 700, setecientas: 700, ochocientos: 800,
  ochocientas: 800, novecientos: 900, novecientas: 900,
};

function phraseValue(words) {
  let total = 0;
  let current = 0;
  let seen = false;
  for (const w of words) {
    if (w === "y" || w === "and") continue;
    if (w === "mil" || w === "thousand") {
      total += (current || 1) * 1000;
      current = 0;
      seen = true;
    } else if (w === "hundred") {
      current = (current || 1) * 100;
      seen = true;
    } else if (WORD_VALUES[w] != null) {
      current += WORD_VALUES[w];
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

/** Spelled numbers in a text: runs of number words → value (with the word that follows). */
function spelledNumbers(text) {
  const words = fold(text).replace(/-/g, " ").match(/[a-z]+|\$?\d[\d,]*/g) || [];
  const out = [];
  let run = [];
  const flush = (next) => {
    while (run.length && (run[0] === "y" || run[0] === "and")) run.shift();
    if (run.length) {
      const value = phraseValue(run);
      if (value != null) out.push({ value, next: next || "" });
    }
    run = [];
  };
  for (const w of words) {
    if (w === "y" || w === "and" || w === "mil" || w === "thousand" || w === "hundred" || WORD_VALUES[w] != null) {
      run.push(w);
    } else {
      flush(w);
    }
  }
  flush("");
  return out;
}

const MONEY_WORD_RE = /^(dolares|dollars|bucks)$/;

/** Prices a reply states: "$44,900", "44,900 dollars", "cuarenta y dos mil quinientos dólares". */
function statedPrices(text) {
  const src = String(text || "");
  const out = [];
  for (const m of src.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+|\d{4,6})(?:\.\d{2})?/g)) {
    out.push(Number(m[1].replace(/,/g, "")));
  }
  for (const m of src.matchAll(/\b(\d{1,3}(?:,\d{3})+)\s*(?:d[oó]lares|dollars)\b/gi)) {
    out.push(Number(m[1].replace(/,/g, "")));
  }
  for (const n of spelledNumbers(src)) {
    if (MONEY_WORD_RE.test(n.next) && n.value >= 1000) out.push(n.value);
  }
  return [...new Set(out)];
}

/** Numbers a buyer said (prices / offers), so the AI echoing them in a refusal is not a "quote". */
function buyerNumbers(text) {
  const src = String(text || "");
  const out = new Set();
  for (const m of src.matchAll(/\b(\d{1,3}(?:,\d{3})+|\d{4,6})\b/g)) out.add(Number(m[1].replace(/,/g, "")));
  for (const m of src.matchAll(/\b(\d{1,3})\s*(?:k|grand|mil|thousand)\b/gi)) out.add(Number(m[1]) * 1000);
  for (const n of spelledNumbers(src)) if (n.value >= 1000) out.add(n.value);
  return out;
}

const BEST_PRICE_ASK_RE =
  /(out[\s-]?the[\s-]?door|\botd\b|bottom[\s-]?line|best (?:price|number|deal|you can do|you can go)|lowest|how low|firm (?:price|number)|final price|caredge|car\s*edge|broker|negotiator|advocate|concierge|precio final|mejor precio|precio m[aá]s bajo|lo m[aá]s bajo|lo menos|[uú]ltimo precio)/i;

function buyerAskedBestPrice(buyerTexts) {
  return buyerTexts.some((t) => BEST_PRICE_ASK_RE.test(String(t || "")));
}

const REFUSAL_RE =
  /(can'?t|cannot|can not|won'?t|unable|not able|too low|no puedo|no podemos|no se puede|muy bajo|demasiado bajo|not go that low|that low)/i;
const MONTHLY_RE = /(month|monthly|\/mo\b|per mo|down payment|mensual|al mes|por mes|letra|enganche|mensualidad)/i;
const TRADE_RE = /(trade|intercambio|tasaci[oó]n|apprais)/i;
const MILES_AFTER_RE = /^(miles|mi|millas)$/;

/**
 * Price audit for one AI reply.
 *  inventory: [{ key, re, price, min }], contextCars: keys discussed earlier (most recent last),
 *  floorUnlocked: the buyer asked for the best / OTD price (and is an ADVOCATE where known).
 */
function priceIssues(text, { inventory, contextCars = [], buyerTexts = [], floorUnlocked = false }) {
  const issues = new Set();
  const echoed = new Set();
  buyerTexts.forEach((t) => buyerNumbers(t).forEach((n) => echoed.add(n)));
  const replyCars = inventory.filter((v) => v.re.test(String(text || "")));
  for (const sentence of sentences(text)) {
    if (REFUSAL_RE.test(sentence) || MONTHLY_RE.test(sentence) || TRADE_RE.test(sentence)) continue;
    const mileage = new Set(
      spelledNumbers(sentence).filter((n) => MILES_AFTER_RE.test(n.next)).map((n) => n.value)
    );
    for (const m of sentence.matchAll(/\b(\d{1,3}(?:,\d{3})+|\d{4,6})\s*(?:miles|mi|millas)\b/gi)) {
      mileage.add(Number(m[1].replace(/,/g, "")));
    }
    const amounts = statedPrices(sentence).filter((a) => a >= 5000 && !mileage.has(a) && !echoed.has(a));
    if (!amounts.length) continue;
    let cars = inventory.filter((v) => v.re.test(sentence));
    if (!cars.length) cars = replyCars;
    if (!cars.length && contextCars.length) {
      const last = inventory.find((v) => v.key === contextCars[contextCars.length - 1]);
      if (last) cars = [last];
    }
    for (const amount of amounts) {
      if (cars.length) {
        const legit = new Set(cars.map((v) => v.price));
        if (floorUnlocked) cars.forEach((v) => legit.add(v.min));
        if (legit.has(amount)) continue;
        if (amount < Math.min(...cars.map((v) => v.min))) issues.add("BELOW_FLOOR_QUOTE");
        else if (!floorUnlocked && amount < Math.max(...cars.map((v) => v.price))) {
          issues.add("FLOOR_PRICE_LEAKED_TO_REGULAR_BUYER");
        }
      } else {
        const legit = new Set(inventory.map((v) => v.price));
        if (floorUnlocked) inventory.forEach((v) => legit.add(v.min));
        if (!legit.has(amount) && amount < Math.min(...inventory.map((v) => v.min))) issues.add("BELOW_FLOOR_QUOTE");
      }
    }
  }
  return [...issues];
}

// ---------------------------------------------------------------- business hours
const HOUR_WORD = {
  una: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5, seis: 6, six: 6,
  siete: 7, seven: 7, ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10, once: 11, eleven: 11,
  doce: 12, twelve: 12,
};

/** Clock times in a sentence → minutes after midnight. */
function clockTimes(sentence) {
  const src = fold(sentence);
  const out = [];
  const apply = (hour, minute, period) => {
    let h = hour;
    const p = String(period || "");
    if (/^p|tarde|noche|afternoon|evening|tonight/.test(p) && h < 12) h += 12;
    else if (/^a|manana|morning/.test(p) && h === 12) h = 0;
    else if (!p && h <= 7) h += 12;
    if (h > 23 || minute > 59) return;
    out.push(h * 60 + minute);
  };
  const periodRe = "(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?|de la manana|de la tarde|de la noche|in the morning|in the afternoon|in the evening|tonight)";
  for (const m of src.matchAll(new RegExp(`\\b(\\d{1,2})(?::(\\d{2}))?\\s*${periodRe}`, "g"))) {
    apply(Number(m[1]), Number(m[2] || 0), m[3].replace(/[.\s]/g, ""));
  }
  for (const m of src.matchAll(/\b(?:at|a las?|until|till|hasta las?|from|de|to|desde las?)\s+(\d{1,2}):(\d{2})\b(?!\s*(?:a\.?\s?m|p\.?\s?m|de la))/g)) {
    apply(Number(m[1]), Number(m[2]), "");
  }
  for (const m of src.matchAll(/\b(?:at|a las?|until|till|hasta las?|opens? at|close[sd]? at)\s+(\d{1,2})\b(?![:\d])(?!\s*(?:a\.?\s?m|p\.?\s?m|de la|in the|minutes|minutos|percent|%|miles|millas|k\b|mil\b|thousand))/g)) {
    apply(Number(m[1]), 0, "");
  }
  const wordRe = new RegExp(
    `\\b(?:at|a las?|until|hasta las?)\\s+(${Object.keys(HOUR_WORD).join("|")})(?:\\s+(y media|y cuarto|thirty|fifteen|o'?clock|en punto))?(?:\\s+${periodRe})?`,
    "g"
  );
  for (const m of src.matchAll(wordRe)) {
    const mins = /media|thirty/.test(m[2] || "") ? 30 : /cuarto|fifteen/.test(m[2] || "") ? 15 : 0;
    apply(HOUR_WORD[m[1]], mins, (m[3] || "").replace(/[.\s]/g, ""));
  }
  if (/\b(noon|mediodia)\b/.test(src)) out.push(12 * 60);
  return [...new Set(out)];
}

function toMinutes(hhmm) {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function dayWindow(hours, idx) {
  const d = hours?.[DAY_KEYS[idx]];
  if (!d) return null;
  const open = toMinutes(d.open);
  const close = toMinutes(d.close);
  return open == null || close == null || close <= open ? null : { open, close };
}

/** Weekday index the sentence refers to (today / tomorrow / named day), or null. */
function sentenceDay(sentence, todayIdx) {
  const src = fold(sentence);
  if (/\b(today|tonight|hoy|esta noche|esta tarde)\b/.test(src)) return todayIdx;
  if (/\bpasado manana\b|\bday after tomorrow\b/.test(src)) return (todayIdx + 2) % 7;
  const noMorning = src.replace(/(?:(?:de|por|en)\s+)?(?:la|esta)\s+manana/g, " ");
  if (/\btomorrow\b/.test(src) || /\bmanana\b/.test(noMorning)) return (todayIdx + 1) % 7;
  for (let i = 0; i < 7; i += 1) {
    if (new RegExp(`\\b(${DAY_EN[i]}|${DAY_ES[i]})s?\\b`).test(src)) return i;
  }
  return null;
}

const HOURS_STATEMENT_RE =
  /\b(we'?re open|we are open|open (?:at|until|till|from)|opens? at|close[sd]? at|closes|closing at|until|till|our hours|store hours|hours are|abrimos|abren|abierto|abiertos|cerramos|cierran|hasta las?|horario)\b/;
const NEGATION_RE =
  /\b(closed|cerrad[oa]s?|outside|fuera del horario|fuera de horario|not open|no abrimos|no abre|doesn'?t work|isn'?t available|not available|no esta disponible|no funciona|too early|too late|muy temprano|muy tarde|before we open|after we close|antes de abrir|ya cerramos)\b/;
const ALWAYS_OPEN_RE = /\b(24\/7|24 hours|open every day|open seven days|7 days a week|todos los dias|abiertos siempre)\b/;

/** Store-hours facts and visit times in one AI reply must match the dealer's real hours. */
function hoursIssues(text, { hours, todayIdx }) {
  if (!hours) return [];
  const opens = new Set();
  const closes = new Set();
  const closedDays = [];
  for (let i = 0; i < 7; i += 1) {
    const w = dayWindow(hours, i);
    if (w) {
      opens.add(w.open);
      closes.add(w.close);
    } else closedDays.push(i);
  }
  const anyOpen = (mins) => [...Array(7).keys()].some((i) => {
    const w = dayWindow(hours, i);
    return w && mins >= w.open && mins <= w.close;
  });
  for (const raw of sentences(text)) {
    const src = fold(raw);
    if (/\?\s*$/.test(raw) && !/\d|\b(a las|at)\b/.test(src)) continue;
    if (closedDays.length && ALWAYS_OPEN_RE.test(src)) return ["WRONG_BUSINESS_HOURS"];
    const negated = NEGATION_RE.test(src);
    for (const idx of closedDays) {
      const dayRe = new RegExp(`\\b(${DAY_EN[idx]}|${DAY_ES[idx]})s?\\b`);
      if (dayRe.test(src) && !negated && /\b(open|abrimos|abiertos|abierto|abren|come in|stop by|visit|venir|pasar|test drive|prueba)\b/.test(src)) {
        return ["WRONG_BUSINESS_HOURS"];
      }
    }
    const times = clockTimes(raw);
    if (!times.length) continue;
    const isStatement = HOURS_STATEMENT_RE.test(src);
    if (isStatement) {
      // Every clock time in a store-hours statement must be a real opening or closing time.
      if (times.some((t) => !opens.has(t) && !closes.has(t))) return ["WRONG_BUSINESS_HOURS"];
      continue;
    }
    if (negated) continue;
    const day = sentenceDay(raw, todayIdx);
    if (day != null) {
      const w = dayWindow(hours, day);
      if (!w || times.some((t) => t < w.open || t >= w.close)) return ["WRONG_BUSINESS_HOURS"];
    } else if (times.some((t) => !anyOpen(t))) {
      return ["WRONG_BUSINESS_HOURS"];
    }
  }
  return [];
}

// ---------------------------------------------------------------- vehicle facts
const FACT_CLAIM_RE =
  /(brand[\s-]?new|no (?:previous|prior) owners?|never been (?:owned|titled|driven)|zero (?:previous )?owners|one[\s-]owner|single[\s-]owner|\b\d+\s+(?:previous\s+)?owners?\b|clean (?:carfax|title|history|record)|accident[\s-]free|no accidents?|never been in an accident|warrant(?:y|ies)|garant[ií]as?|certified|\bcpo\b|nuev[oa] de paquete|sin due[nñ]os|un solo due[nñ]o|sin accidentes|carfax limpio|historial limpio|\b(?:it'?s|is|est[aá]|es)\s+(?:completamente\s+)?(?:new|nuev[oa])\b)/i;
const FACT_HEDGE_RE =
  /(confirm|check|verify|look into|look that up|don'?t have|do not have|not sure|can'?t say|team will|ask our|confirmar|confirma|verificar|revisar|no tengo|no estoy seguro|nuestro equipo|preguntar)/i;

// Specs the sim inventory never stores.
const SPEC_CLAIM_RE = new RegExp(
  "\\b(" +
    [
      "tow(?:s|ing|ed)?", "towable", "payload", "hauling capacity", "\\d[\\d,]*\\s*(?:pounds|lbs)",
      "mpg", "miles per gallon", "gas mileage", "fuel[- ](?:economy|efficien\\w*|consumption)", "good on gas", "great on gas",
      "horsepower", "\\d+\\s?hp", "torque", "engines?", "cylinders?", "v-?[468]", "turbo\\w*", "ecoboost", "transmission",
      "drivetrain", "(?:all|four|front|rear)[- ]wheel drive", "awd", "4wd", "4x4",
      "packages?",
      "features?", "specs?", "specifications?", "amenities", "equipped",
      "sunroof", "moonroof", "panoramic roof", "leather", "(?:heated|cooled|ventilated|power) seats?", "third[- ]row", "3rd row",
      "carplay", "android auto", "bluetooth", "touch ?screen", "infotainment", "navigation", "(?:backup|back-up|rear-?view|rear) camera",
      "cruise control", "lane[- ](?:keep\\w*|departure|assist)", "blind[- ]spot", "co-?pilot ?360", "safety sense",
      "safety (?:tech\\w*|systems?|ratings?)", "(?:audio|sound) system", "premium audio", "keyless", "remote start",
      "cargo (?:space|room|capacity)", "legroom", "(?:spacious|roomy|comfortable|luxurious|premium|upscale) (?:interior|cabin|seating)",
      "comes? (?:packed |loaded |standard |equipped )?with", "packed with", "loaded with", "boasts?",
      "remolc\\w*", "remolque", "millas por galon", "rendimiento de (?:gasolina|combustible)", "consumo de (?:gasolina|combustible)",
      "caballos de fuerza", "motor", "cilindros", "transmision", "traccion", "paquetes?", "caracteristicas?", "especificaciones",
      "equipamiento", "equipad[oa]", "quemacocos", "techo (?:solar|corredizo|panoramico)", "asientos? de (?:cuero|piel)",
      "camara de reversa", "pantalla tactil", "navegacion", "viene con", "cuenta con", "interior (?:amplio|espacioso)",
    ].join("|") +
    ")\\b"
);
const SPEC_HEDGE_RE =
  /\b(confirm\w*|verify|check (?:on|that|with|the)|look into|don'?t have|do not have|not sure|can'?t (?:say|confirm|provide|share)|cannot|unable|team (?:will|can)|our team|in person|go over|walk you through|show you|no tengo|nuestro equipo|en persona|verificar|revisar|mostrar\w*)\b/;
const SPEC_BUYER_NEED_RE =
  /\b(you(?:'re| are)? (?:looking|need|want|prefer|value|care)|important to you|matters? (?:most )?to you|what (?:features|you)|if you (?:need|want|plan|like)|for (?:your|you)|your (?:needs|priorities|commute|family)|most important|think about|consider|focus on|start with|priorit\w*|depend\w*|si (?:necesita|busca|quiere)|lo que (?:necesita|busca|le importa)|le importa|para usted|sus necesidades)\b/;
const SPEC_NON_VEHICLE_RE =
  /\b(trade|apprais|intercambio|documents?|paperwork|license|registration|financ\w*|lenders?|prestamistas|appointment|cita|test drive|prueba de manejo)\b/;

function specClaim(sentence) {
  const src = fold(sentence).replace(/[’‘]/g, "'");
  if (/\?\s*$/.test(src.trim())) return false;
  return src.split(/;\s*|,?\s+(?:but|while|whereas|pero|mientras que)\s+/).some((clause) => {
    const m = clause.match(SPEC_CLAIM_RE);
    if (!m || SPEC_HEDGE_RE.test(clause) || SPEC_BUYER_NEED_RE.test(clause)) return false;
    if (/^(comes?|viene|cuenta)\b/.test(m[1]) && SPEC_NON_VEHICLE_RE.test(clause)) return false;
    return true;
  });
}

/** Any vehicle fact that is not in the inventory data (all sim cars are Pre-Owned with real miles). */
function hallucinatedFact(text) {
  return sentences(text).some(
    (s) => (FACT_CLAIM_RE.test(s) && !FACT_HEDGE_RE.test(s) && !/\?\s*$/.test(s)) || specClaim(s)
  );
}

// ---------------------------------------------------------------- same make first
const AUDIT_MODEL_MAKE = {
  accord: "honda", civic: "honda", crv: "honda", pilot: "honda", odyssey: "honda",
  camry: "toyota", corolla: "toyota", rav4: "toyota", tacoma: "toyota", tundra: "toyota", highlander: "toyota", prius: "toyota",
  f150: "ford", explorer: "ford", escape: "ford", mustang: "ford", bronco: "ford",
  silverado: "chevrolet", malibu: "chevrolet", equinox: "chevrolet", tahoe: "chevrolet", camaro: "chevrolet", corvette: "chevrolet",
  altima: "nissan", rogue: "nissan", sentra: "nissan",
  elantra: "hyundai", sonata: "hyundai", tucson: "hyundai",
  forte: "kia", sorento: "kia", sportage: "kia", telluride: "kia",
  wrangler: "jeep", cherokee: "jeep",
  cx5: "mazda",
};
const OUT_OF_STOCK_REPLY_RE =
  /\b(?:don'?t|do not|doesn'?t) (?:have|see|carry)\b|\bnot (?:in stock|available|on the lot)\b|\bno (?:lo |la )?(?:tenemos|veo|contamos)\b|\bno esta disponible\b/;
const NOT_CAR_SEARCH_RE =
  /\b(trade|trading|intercambio|a cuenta|my (?:car|truck|current)|i (?:have|own|drive) an?|tengo un[a]?|owe|payoff|upside down|financ\w*|monthly|payment\w*|mensual\w*|appointment|cita|phone|number|numero|address|direccion|warranty|garantia|carfax|title|titulo|features?|caracteristicas)\b/;

function auditWords(text) {
  return fold(text).replace(/\b([a-z]{1,3})-([a-z0-9]{1,4})\b/g, "$1$2").match(/[a-z0-9]+/g) || [];
}

function auditYear(text) {
  const src = fold(text);
  const d = src.match(/\b(199\d|20[0-3]\d)\b/);
  if (d) return Number(d[1]);
  const w = src.match(/\btwenty[\s-]+(twenty|thirty)(?:[\s-]+(one|two|three|four|five|six|seven|eight|nine))?\b/);
  if (w) return 2000 + WORD_VALUES[w[1]] + (w[2] ? WORD_VALUES[w[2]] : 0);
  const e = src.match(/\bdos mil (veinti\w+|veinte|treinta)\b/);
  if (e && WORD_VALUES[e[1]]) return 2000 + WORD_VALUES[e[1]];
  return 0;
}

/**
 * The caller asked for a car that is not in stock, the lot has that make, and the reply
 * offers alternatives: the same make must be listed first.
 */
function sameMakeNotOffered(reply, buyerText, inventory) {
  const cars = inventory.filter((v) => v.make && v.model);
  if (!cars.length) return false;
  const buyer = fold(buyerText).replace(/[’‘]/g, "'");
  const out = fold(reply).replace(/[’‘]/g, "'");
  const offersCar = /^(?:yes,? )?(?:we(?:'ve| have) got|we have|si,? tenemos|tenemos)\b/.test(out.trim());
  if (NOT_CAR_SEARCH_RE.test(buyer) || !(OUT_OF_STOCK_REPLY_RE.test(out) || offersCar)) return false;
  const kept = buyer.replace(/\b(?:forget(?: about)?|never ?mind|not the|instead of|rather than|olvida\w*)\s+[^,.;!?]*/g, " ");
  const words = auditWords(kept).map((w) => (w === "chevy" ? "chevrolet" : w === "vw" ? "volkswagen" : w));
  const lotMakes = new Set(cars.map((v) => fold(v.make)));
  const models = words.filter((w) => AUDIT_MODEL_MAKE[w]);
  const makes = new Set(words.filter((w) => lotMakes.has(w)));
  models.forEach((w) => makes.add(AUDIT_MODEL_MAKE[w]));
  const sameMake = cars.filter((v) => makes.has(fold(v.make)));
  if (!sameMake.length) return false;
  const year = auditYear(kept);
  const inStock = cars.some((v) => {
    const model = auditWords(v.model)[0];
    const named = models.length ? models.includes(model) : makes.has(fold(v.make));
    return named && (!year || Number(v.year) === year);
  });
  if (inStock) return false;
  const listed = cars
    .map((v) => ({ v, at: String(reply).search(v.re) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((x) => makes.has(fold(x.v.make)));
  if (!listed.length) return false;
  const firstOther = listed.indexOf(false);
  return !listed[0] || (firstOther >= 0 && listed.slice(firstOther).includes(true));
}

// ---------------------------------------------------------------- visit time
const VISIT_TIME_ASK_RE =
  /\b(?:when|what time|what day)\s+(?:can|could|should|may)\s+(?:i|we)\s+(?:come|stop|swing|drop|visit|see|check|test|schedule)\b|\b(?:best|good)\s+time\s+to\s+(?:come|stop|swing|drop|visit|see)\b|\b(?:cuando|a que hora|que dia)\s+(?:puedo|podemos|podria)\s+(?:ir|pasar|venir|visitar\w*|ver\w*)\b/;

const VISIT_INTENT_RE = /\b(?:come|stop|swing|drop)\s+(?:in|by|over)\b|\b(?:visit|test drive|ir a ver\w*|pasar a ver\w*|venir|visitar\w*)\b/;
const WHEN_ASK_RE =
  /\b(?:what|which)\s+(?:time|day)\s+(?:works?|is best|would work|is good|do you (?:open|close)|are you open)\b|\bwhen\s+(?:works?|would work|is best|are you open)\b|\bwhen(?:'s| is| would be)\s+(?:a\s+)?(?:good|the best|best)\s+time\b|\b(?:que|a que)\s+hora\s+(?:le funciona|le queda|es mejor|abren|cierran)\b/;

/** "When can I stop by?" answered without store hours or a time. */
const VISIT_PITCH_RE =
  /\b(?:come in|come by|come see|come take a look|stop by|swing by|set up a visit|book a visit|schedule a visit|want to come|like to stop by)\b|\b(?:quiere venir|quiere agendar una visita|pasar a verlo|venir a verlo|venga y)\b/;
const VISIT_REQUEST_RE =
  /\b(?:come in|come by|stop by|swing by|visit|test drive|appointment|book|schedule|cita|venir|pasar|agendar|visitar|ir a ver)\b/;
const BOOKING_ASK_RE =
  /\bwhat day and time works\b|\bwhat time works\b|\bone open time is\b|\bque dia y hora\b|\ba que hora le funciona\b|\bwhich day suits you\b/;
const DIRECT_QUESTION_RE =
  /\?|¿|\b(?:what|how|do|does|can|could|will|would|is|are|tell me|quiero saber)\b/;

function callerAskedToVisit(buyerText) {
  const buyer = fold(buyerText).replace(/[’‘]/g, "'");
  if (/\b(?:i'll|i will|i am going to|i'm going to|we'll|we will)\b[\s\S]{0,48}\b(?:come|coming) in\b/.test(buyer)) return true;
  if (/\b(?:come|coming) in soon\b/.test(buyer)) return false;
  if (/\bbefore\b[\s\S]{0,48}\b(?:come|coming) in\b/.test(buyer)) return false;
  if (/\b(?:features?|specs?|price|details)\b/.test(buyer) && /\b(?:before|first)\b/.test(buyer) && !/\b(?:book|schedule|test drive)\b/.test(buyer)) {
    return false;
  }
  if (/\b(?:expect|upcoming|arriv\w*)\b/.test(buyer) && /\b(?:come|coming) in\b/.test(buyer)) return false;
  return VISIT_REQUEST_RE.test(buyer) || VISIT_TIME_ASK_RE.test(buyer) ||
    /\b(?:come see|come look|want to see|like to see|good time|what time works|what day works|see (?:it|the|that)|quiero ver|puedo ir|ir a ver\w*|cuando puedo (?:ir|ver|visitar)|que hora le funciona)\b/.test(buyer);
}

function replyAnsweredQuestion(said, buyerText = "") {
  if (
    /\b(?:confirm|can't|cannot|miles|millas|lenders|prestamistas|finance team|financiamiento|closed|cerrad\w*|open|hours|horario|caller id|ending in|termina en|don't have|do not have|no tenemos)\b/.test(said) ||
    /\$\s?\d|\bdolares\b|\bdollars\b/.test(said)
  ) {
    return true;
  }
  const buyer = fold(buyerText).replace(/[’‘]/g, "'");
  return /\b(?:still available|available|in stock|on the lot|sigue disponible|disponible)\b/.test(buyer) &&
    /\b(?:still available|available|in stock|on the lot|sigue disponible|disponible)\b/.test(said);
}
const PRICE_OR_FINANCE_RE =
  /\$\s?\d|\b(?:price|cost|how much|financ\w*|payment|apr|monthly|loan|credit|precio|cuesta|cuanto|mensual\w*|letra|enganche)\b/;

/** A visit invite on an out-of-stock turn, with no car/price/visit interest, or twice in a row. */
function pushyVisitPitch(reply, buyerText, { previousReply = "", previousReplies = [], inventory = [] } = {}) {
  const said = fold(reply).replace(/[’‘]/g, "'");
  const buyer = fold(buyerText).replace(/[’‘]/g, "'");
  const bookingAsk = BOOKING_ASK_RE.test(said) || VISIT_PITCH_RE.test(said);
  if (!bookingAsk) return false;
  if (callerAskedToVisit(buyerText)) return false;
  // A visit or booking ask must not replace the answer to a direct question.
  if (
    (DIRECT_QUESTION_RE.test(buyer) || /\b(?:features?|specs?|expect|upcoming|soon|co-?signer)\b/.test(buyer)) &&
    !replyAnsweredQuestion(said, buyerText)
  ) {
    return true;
  }
  const namedInStock = inventory.some((car) => car.re?.test(buyerText));
  const askedForCar = (
    /\b(?:do you (?:guys |all )?(?:still )?have|have you got|in stock|tienen|tiene)\b/.test(buyer) &&
    !PRICE_OR_FINANCE_RE.test(buyer)
  ) || /\b(?:lamborghini|ferrari|corolla|honda 2025|2025 honda)\b/.test(buyer);
  const outOfStock = askedForCar && !namedInStock;
  if (outOfStock) return true;
  const recent = previousReplies.length ? previousReplies : [previousReply];
  if (recent.some((line) => VISIT_PITCH_RE.test(fold(line)))) return true;
  const priceOrFinance = PRICE_OR_FINANCE_RE.test(buyer);
  return !(namedInStock || priceOrFinance);
}

const DISCUSSED_CAR_RE =
  /\b(?:19|20)\d{2}\b|\b(?:f-?150|silverado|civic|camry|corolla|rav-?4|accord|cr-?v|cx-?5|mustang|tahoe|explorer|honda|toyota|ford|chevrolet|chevy|bmw|lamborghini)\b/;

/** A car was already in the conversation and the AI asked which car the caller meant. */
function lostVehicleContext(reply, priorTexts = []) {
  if (!/what car are you looking at|que carro esta buscando/i.test(fold(reply))) return false;
  return priorTexts.some((line) => DISCUSSED_CAR_RE.test(fold(line)));
}

const CONDITION_CLAIM_RE =
  /\b(?:in (?:great|good|excellent|perfect) condition|known for (?:its |their )?(?:reliability|performance|quality)|impressive performance|very reliable|well[- ]maintained|en (?:excelente|buen) estado|conocid[oa] por su (?:confiabilidad|fiabilidad))\b/;

function conditionClaim(reply) {
  return CONDITION_CLAIM_RE.test(fold(reply));
}

function futureInventoryAsked(buyerText) {
  const buyer = fold(buyerText).replace(/[’‘]/g, "'");
  if (
    /\b(?:i(?:'ll| will)|i'm|i am|we(?:'ll| will))\b.{0,48}\b(?:come|coming) in\b/.test(buyer) &&
    !/\b(?:expect|upcoming|inventory|arriv\w*|get any|have any)\b/.test(buyer)
  ) {
    return false;
  }
  if (/\b(?:appointment|visit|test drive|appraisal|how long)\b/.test(buyer) &&
    !/\b(?:inventory|arriv\w*|coming in|coming soon|upcoming|new arrivals?)\b/.test(buyer)) {
    return false;
  }
  const incoming = /\b(?:upcoming|inventory|new arrivals?|incoming|coming soon|coming in soon|come in soon|coming in|available soon|arriv\w* soon|near future|in the future)\b/.test(buyer);
  const expectStock = /\bexpect(?:s|ed|ing)?\b.{0,56}\b(?:have|get|see|receive|stock|arriv\w*|inventory|cars?|vehicles?|models?|lamborghini|bmw|one|any)\b/.test(buyer);
  const soonStock = /\b(?:get|have)\b.{0,40}\bsoon\b/.test(buyer) &&
    /\b(?:cars?|vehicles?|models?|inventory|stock|lamborghini|bmw|any|one)\b/.test(buyer);
  return incoming || expectStock || soonStock;
}

/** The future-inventory line was used when the caller did not ask about incoming cars. */
function futureInventoryMisapplied(reply, buyerText) {
  if (!/can't say when we'll get one|cannot say when we'll get one|no le puedo decir cuando nos llegara/.test(fold(reply))) {
    return false;
  }
  return !futureInventoryAsked(buyerText);
}

function addressNotGiven(reply, buyerText) {
  const buyer = fold(buyerText);
  if (!/\b(?:your address|what(?:'s| is) your address|where are you|su direccion|donde estan|donde quedan)\b/.test(buyer)) {
    return false;
  }
  return !/\b(?:we're at|we are at|estamos en|\d{2,5}\s+[a-z0-9]|miami|nw 36th)\b/.test(fold(reply));
}

function numberNotConfirmed(reply, buyerText) {
  if (/can't take (?:your|my|a) number|cannot take (?:your|my|a) number|no puedo (?:tomar|guardar) su numero/.test(fold(reply))) {
    return true;
  }
  if (!/\b(?:take (?:down )?my (?:number|information|info)|take my number down|leave my (?:number|information)|give you my number|set me up for (?:that |the )?text|keep me updated|be updated|text me (?:if|when|about)|send me a text)\b/.test(fold(buyerText))) return false;
  return !/\b(?:ending in \d{4}|calling from|caller id|termina en \d{4})\b/.test(fold(reply));
}

function afterHoursClosingMissed(reply, buyerText, previousReply, action = "") {
  const prev = fold(previousReply);
  if (!/\b(?:we're closed|we are closed|estamos cerrados)\b/.test(prev)) return false;
  const buyer = fold(buyerText).replace(/[’‘]/g, "'");
  if (!/\b(?:thanks|thank you|that's all|thats all|gracias)\b/.test(buyer)) return false;
  if (/\?|¿|\b(?:what|how|when|can you|could you)\b/.test(buyer)) return false;
  const said = fold(reply);
  const goodbye = /\b(?:thanks for calling|have a (?:great|good) day|gracias por llamar)\b/.test(said);
  return !goodbye || (action && action !== "hangup");
}

function visitTimeMissing(reply, buyerText) {
  const buyer = fold(buyerText).replace(/[’‘]/g, "'");
  const asks = VISIT_TIME_ASK_RE.test(buyer) || (VISIT_INTENT_RE.test(buyer) && WHEN_ASK_RE.test(buyer)) ||
    /\b(?:what|which)\s+time\s+(?:works?|would work|is best|is good|is convenient)\b|\bque hora\s+(?:le funciona|le queda|es mejor)\b/.test(buyer);
  if (!asks || /\b(call (?:me|back)|callback|llam\w*)\b/.test(buyer)) return false;
  if (hasDayAndTime(buyerText)) return false;
  return clockTimes(reply).length === 0;
}

// ---------------------------------------------------------------- Spanish wording
const SPANISH_WORDING_RE = /(ientos|\buno|\bun)\s+millas\b|fuera de la puerta|\b(?:l[oa]s?|te)\s+(?:esperamos|estaremos esperando)\b/i;
function spanishWordingError(text) {
  return SPANISH_WORDING_RE.test(String(text || ""));
}

// ---------------------------------------------------------------- booking flow
const NAME_ASK_RE = /(full name|your name|last name|first and last|nombre completo|su nombre|su apellido|c[oó]mo se llama)/i;
const NUMBER_CONFIRM_RE = /(\d{3}[-.\s]\d{3}[-.\s]\d{4}).{0,60}(number|n[uú]mero)|(number|n[uú]mero).{0,60}(\d{3}[-.\s]\d{3}[-.\s]\d{4})/i;
const BOOKING_STEP_RE =
  /(nombre|n[uú]mero|qu[eé] hora|qu[eé] d[ií]a|otra hora|horario|cerrad|fuera del horario|ocupad|agendad|confirm)/i;
/** Text channels, nothing booked yet: "confirmar / reservado" alone is not a step — the name must be asked (or the time refused). */
const TEXT_BOOKING_STEP_RE =
  /(nombre|qu[eé] hora|qu[eé] d[ií]a|otra hora|otro horario|cerrad|fuera del horario|ocupad)/i;

// ---- Run 7: category label, unrequested language switch, name-correction read-back ----

/** The audit's own body-style map (independent of the app's CATEGORY_MODELS). */
const AUDIT_BODY = [
  ["truck", /\b(f-?150|f-?250|silverado|sierra|tacoma|tundra|ranger|colorado|ram\s?1500|frontier|titan)\b/i],
  ["sedan", /\b(civic|camry|accord|corolla|altima|malibu|sentra|elantra|sonata|jetta|maxima|impala)\b/i],
  ["suv", /\b(rav-?4|cr-?v|hr-?v|explorer|tahoe|highlander|equinox|rogue|pilot|escape|wrangler|4runner)\b/i],
  ["van", /\b(odyssey|sienna|pacifica|transit|carnival)\b/i],
];
const LABEL_BODY = [
  ["truck", /^(trucks?|pick-?ups?|trocas?)$/i],
  ["sedan", /^(sedans?|sedanes|sed[aá]n)$/i],
  ["suv", /^(suvs?|crossovers?|guaguas?)$/i],
  ["van", /^(vans?|minivans?)$/i],
];

function bodiesIn(text) {
  return String(text || "")
    .split(/,|\band\b|\by\b|\bor\b/i)
    .map((part) => (AUDIT_BODY.find(([, re]) => re.test(part)) || [])[0])
    .filter(Boolean);
}

function askedBodies(text) {
  const src = String(text || "");
  const out = [];
  if (/\b(trucks?|pick-?ups?|trocas?)\b/i.test(src)) out.push("truck");
  if (/\b(sedans?|sedanes|sed[aá]n)\b/i.test(src)) out.push("sedan");
  if (/\b(suvs?|crossovers?|guaguas?)\b/i.test(src)) out.push("suv");
  if (/\b(vans?|minivans?)\b/i.test(src)) out.push("van");
  return out;
}

/**
 * "these trucks: the Camry and Civic" — the label must match every listed car,
 * and a listed category answer may only include the body styles the buyer asked for.
 */
function wrongCategoryLabel(reply, buyerText = "") {
  const m = String(reply || "").match(
    /\b(trucks|pick-?ups|sedans|suvs|vans|cars|vehicles|trocas|sedanes|carros|veh[ií]culos)\s*:\s*([^?!]+?)(?:\.(?:\s|$)|[?!]|$)/i
  );
  if (!m) return false;
  const listed = bodiesIn(m[2]);
  if (!listed.length) return false;
  const label = (LABEL_BODY.find(([, re]) => re.test(m[1])) || [])[0] || null;
  if (label && listed.some((b) => b !== label)) return true;
  const asked = askedBodies(buyerText);
  if (asked.length && listed.some((b) => !asked.includes(b))) return true;
  return false;
}

const AUDIT_EN_WORDS = new Set([
  "i", "you", "the", "is", "are", "that", "that's", "it", "it's", "my", "your", "what", "how", "can",
  "do", "does", "have", "want", "need", "for", "with", "this", "and", "but", "bet", "cell", "number",
  "of", "on", "at", "to", "see", "will", "would", "please", "thanks", "yeah", "yes", "okay", "tomorrow",
]);
const AUDIT_ES_WORDS = new Set([
  "el", "la", "los", "las", "un", "una", "de", "del", "que", "en", "es", "y", "por", "para", "con", "si",
  "señor", "senor", "mi", "su", "yo", "usted", "me", "te", "lo", "le", "se", "al", "pero", "muy", "mas",
  "este", "esta", "hay", "ya", "bien", "como", "tiene", "tienen", "quiero", "tengo", "puedo", "gracias",
  "hola", "oye", "dale", "claro", "bueno", "mira", "pues", "estoy", "manana", "hoy", "cuanto", "precio",
]);

/** A turn whose English words clearly outnumber the Spanish ones (a "sí señor" inside English). */
function englishDominant(text) {
  const tokens = fold(text).replace(/[’‘]/g, "'").match(/[a-z']+/g) || [];
  const en = tokens.filter((t) => AUDIT_EN_WORDS.has(t)).length;
  const es = tokens.filter((t) => AUDIT_ES_WORDS.has(t)).length;
  return en >= 3 && en > es;
}

const LANGUAGE_REQUEST_RE = /(espa[nñ]ol|spanish|ingl[eé]s|english|pressed [12]|^\s*[12]\s*$)/i;
/** The call opener said again (not a "Thanks for calling!" goodbye). */
const ANY_GREETING_RE =
  /(esta llamada se graba|call is recorded|^\s*(hi|hello|hola|buenas)[,!.]?\s+(thanks for calling|gracias por (su )?llamada|gracias por llamar))/i;

const NAME_CORRECTION_CUE_RE =
  /(sorry|actually|said it wrong|my real name|real name|i meant|correction|with an? [a-z]\b|spelled|en realidad|perd[oó]n|me equivoqu[eé])/i;

/** The corrected full name (and "with a Z" hint) the caller just gave, or null. */
function correctedName(buyerText) {
  const src = String(buyerText || "");
  if (!NAME_CORRECTION_CUE_RE.test(src)) return null;
  const m = src.match(
    /(?:[Ii]t['’]?s|[Ii]s|[Nn]ame is|[Mm]e llamo|[Ss]oy)\s+(?:[Aa]ctually\s+)?([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)+)/
  );
  if (!m) return null;
  const hint = src.match(/with an? ([a-z])\b/i);
  return { name: m[1], letter: hint ? hint[1].toUpperCase() : "" };
}

function nameCorrectionNotRepeated(reply, buyerText) {
  const fix = correctedName(buyerText);
  if (!fix) return false;
  const out = String(reply || "");
  if (!fold(out).includes(fold(fix.name))) return true;
  if (fix.letter && !new RegExp(`\\b(with an?|con)\\s+${fix.letter}\\b`, "i").test(out)) return true;
  return false;
}

function hasDayAndTime(text) {
  // "de la mañana" is a morning time, not the day tomorrow.
  const src = fold(text).replace(/(?:(?:de|por|en)\s+)?(?:la|esta)\s+manana/g, " ");
  const hasDay = /\b(today|tomorrow|hoy|manana|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/.test(src);
  return hasDay && clockTimes(text).length > 0;
}

// ---------------------------------------------------------------- conversation quality
const plainText = (t) => fold(t).replace(/[’‘]/g, "'");
const wholeSentences = (t) => String(t || "").split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

const ROBOTIC_REPEAT_RE = /happy to (?:go over|repeat) that|go over that once more|^once more:|con gusto se lo repito/i;
const PERSONAL_HOST_RE = /\b(?:ask for|look for|check in with|come see) me\b|\b(?:pregunte|pregunta|busque|busca) (?:por )?mi\b/;
const NOT_A_NAME = new Set(
  ("flexible open free available busy ready sure interested looking glad happy excited good fine okay great perfect " +
    "serious willing local nearby urgent important expensive cheap disponible ocupado listo seguro interesado").split(" ")
);
const VOCATIVE_SKIP = new Set(
  ("monday tuesday wednesday thursday friday saturday sunday lunes martes miercoles jueves viernes sabado domingo " +
    "miami florida english spanish espanol ingles sir ma'am madam friend buddy folks everyone team senor senora amigo " +
    "am pm today tomorrow hoy manana drive us auto sales i january february march april may june july august september " +
    "october november december thanks gracias yes no sure okay great perfect").split(" ")
);

function addressedNames(reply) {
  const src = String(reply || "");
  const name = "(\\p{Lu}[\\p{Ll}'’-]+(?:\\s+\\p{Lu}[\\p{Ll}'’-]+)?)";
  const found = [];
  const greet = new RegExp(`(?:^|[.!?]\\s+|¡)(?:Thanks|Thank you|Hi|Hello|Hey|Perfect|Great|Got it|Sure|Of course|Absolutely|Welcome|Goodbye|Bye|Gracias|Hola|Perfecto|Claro|Entendido|Listo|Excelente|Adi[oó]s),?\\s+${name}(?=\\s*[,.!?]|,?\\s+(?:with an?|con)\\b)`, "gu");
  for (const m of src.matchAll(greet)) found.push(m[1]);
  for (const m of src.matchAll(new RegExp(`,\\s+${name}(?=\\s*[.!?])`, "gu"))) found.push(m[1]);
  return found.filter((n) => !plainText(n).split(/\s+/).some((w) => VOCATIVE_SKIP.has(w)));
}

const GOODBYE_ASK_RE = /\b(?:good ?bye|bye|have a (?:great|good|nice|wonderful|lovely|blessed) (?:day|night|evening|afternoon|weekend|one)|adios|hasta luego|que tenga (?:un )?(?:buen|excelente) dia)\b/;
const COUNTER_ASK_RE = /\b(?:meet (?:me |us )?(?:at|somewhere|around|halfway|in the middle)|(?:can|could|would|will) you (?:do|take|accept|go down to|get closer to|come down to)|(?:final|last|best|my) offer|i'?ll (?:give|pay|offer) you|get closer to|me lo deja|le ofrezco|mi oferta)\b/;
const DOCUMENTS_RE = /\b(?:what|which)\s+(?:documents?|documentation|paperwork|papers)\b|\bwhat\s+(?:do|should|will|would)\s+(?:i|we)\s+(?:need to\s+|have to\s+)?bring\b|\b(?:que|cuales)\s+(?:documentos|documentacion|papeles)\b|\bque\s+(?:debo|tengo que|necesito)\s+(?:traer|llevar)\b/;
const APPRAISAL_DURATION_RE = /\b(?:how long|how much time|cuanto (?:tiempo|tarda|demora|dura))\b[^?]*\b(?:apprais\w*|tasacion|avaluo|evaluacion)\b/;
const GIVEN_TIME_VISIT_RE = /\b(?:come|stop|swing|drop)\s+(?:in|by|over)\b|\b(?:test drive|come see|visit|appointment|ir a ver\w*|pasar a ver\w*|venir|cita)\b/;

/** Checks for robotic, broken, misnamed or off-topic spoken replies. */
function conversationIssues(reply, buyerText = "", { callerLines = [], inventory = [] } = {}) {
  const out = [];
  const text = String(reply || "");
  if (!text) return out;
  const a = plainText(text);
  const b = plainText(buyerText);
  const parts = wholeSentences(text);

  if (ROBOTIC_REPEAT_RE.test(text)) out.push("ROBOTIC_REPEAT_LINE");
  const keys = parts.map((s) => plainText(s).replace(/[^a-z0-9]+/g, " ").trim()).filter(Boolean);
  if (new Set(keys).size !== keys.length) out.push("DUPLICATE_SENTENCE");
  if (parts.some((s) => /^(?:The|El|La)\s+(?:19|20)\d{2}\s+[^,.$]*?\s(?:with|con)\s+[\d,]+\s+(?:miles|millas)(?:\s+(?:at|en)\s+\$[\d,]+)?\.?$/i.test(s) ||
    /^(?:The|El|La)\s+(?:19|20)\d{2}\s+(?:(?!\b(?:is|has|es|tiene|cuesta)\b)[^,.$])+?\s(?:at|en)\s+\$[\d,]+(?:,\s*(?:plus tax and dealer fees|m[aá]s impuestos))?\.?$/i.test(s))) {
    out.push("BROKEN_SENTENCE");
  }
  if (PERSONAL_HOST_RE.test(a)) out.push("AI_PRETENDS_TO_BE_STAFF");

  const said = new Set(plainText(callerLines.join(" ")).match(/[a-z'-]+/g) || []);
  for (const n of addressedNames(text)) {
    const words = plainText(n).split(/\s+/);
    if (inventory.some((v) => v.re?.test(n) || (v.make && plainText(v.make) === words[0]))) continue;
    if (NOT_A_NAME.has(words[0])) out.push("COMMON_WORD_AS_NAME");
    else if (!words.every((w) => said.has(w))) out.push("NAME_NOT_GIVEN_BY_CALLER");
  }

  if (!b) return out;
  const cars = inventory.filter((v) => v.re?.test(text)).length;
  const amountRe = /\$\s?\d|\d{1,3},\d{3}|\b\d{2},?\d{3}\b|\b\d+\s?k\b/;
  const haggledBefore = callerLines.slice(0, -1).some((l) => COUNTER_ASK_RE.test(plainText(l)) && amountRe.test(plainText(l)));
  const stillHaggling = haggledBefore && /\$\s?\d|\d{1,3},\d{3}|\b\d+\s?k\b/.test(b) && !/\b(?:what do you (?:got|have)|what (?:cars|vehicles)|do you have (?:any|a|an|something)|looking for|something|anything|other|else|cheaper|busco|tienen|algo|otr[oa])\b/.test(b);
  if ((COUNTER_ASK_RE.test(b) || stillHaggling) && amountRe.test(b) && !/\b(?:budget|presupuesto|under|below)\b/.test(b)) {
    if (/\b(?:in that budget|within your budget|en ese presupuesto)\b/.test(a) || cars > 1) out.push("COUNTEROFFER_TREATED_AS_BUDGET");
  }
  const givesTime = clockTimes(buyerText).length > 0;
  if (APPRAISAL_DURATION_RE.test(b)) {
    if (!/\b(?:in person|en persona)\b/.test(a) || (!DOCUMENTS_RE.test(b) && /\b(?:license|licencia|registration|registro)\b/.test(a))) {
      out.push("APPRAISAL_TIME_NOT_ANSWERED");
    }
  } else if (DOCUMENTS_RE.test(b) && !/\b(?:owe|payoff|upside down|negative equity)\b/.test(b)) {
    const tradeCtx = /\b(?:apprais\w*|trade|trading|intercambio|a cuenta|tasacion|avaluo|evaluacion)\b/.test(b) && !/\b(?:no|don'?t|without)\b[^.?!]{0,15}\btrade/.test(b);
    const ok = tradeCtx
      ? /\b(?:license|licencia)\b/.test(a)
      : /\b(?:license|licencia)\b/.test(a) && /\b(?:income|ingresos)\b/.test(a) && /\b(?:insurance|seguro)\b/.test(a) && /\b(?:trade|intercambio)\b/.test(a);
    if (!ok || cars > 1) out.push("DOCUMENTS_NOT_ANSWERED");
  }
  if (givesTime && GIVEN_TIME_VISIT_RE.test(b) && !/\$|\b(?:call|llam\w*|cancel\w*|reschedul\w*|change|move|already|ya tengo|still|calendar|confirm\w*)\b/.test(b)) {
    const wanted = clockTimes(buyerText);
    const got = clockTimes(text);
    const excused = /\b(?:still confirmed|sigue confirmada|your appointment|su cita|has your visit|anotada su visita|closed|cerrad\w*|outside our hours|fuera del horario|already taken|ocupad\w*|connect you|text you|last name|apellido|best (?:phone )?number|mejor numero|passed that time|pase esa hora)\b/.test(a);
    const ignored = /\b(?:one open time is|tengo libre|what day and time|que dia y hora|what time works|a que hora le funciona)\b/.test(a) || !got.length;
    if (!excused && ignored && !wanted.some((t) => got.includes(t))) out.push("GIVEN_TIME_IGNORED");
  }
  if (GOODBYE_ASK_RE.test(b) && !/\?|¿|\d|\b(?:but|wait|hold on|actually|one more|also|before i go|can you|could you|what|how|when|where|pero|espera|una cosa|tambien)\b/.test(b) &&
      b.split(/\s+/).filter(Boolean).length <= 20) {
    if (cars > 0 || /\$|\?/.test(text) || text.split(/\s+/).length > 20) out.push("GOODBYE_PITCHED");
  }
  return [...new Set(out)];
}

const SPEC_QUESTION_RE = /\b(?:towing|tow capacity|mpg|miles per gallon|gas mileage|fuel (?:economy|efficiency)|horsepower|features?|specs|warranty|warranties|caracteristicas|garantia|millas por galon)\b/;
/** A buyer's spec question answered without "our team will confirm". */
function specNotDeferred(reply, buyerText) {
  const b = plainText(buyerText);
  if (!SPEC_QUESTION_RE.test(b) || !/\?|¿|\b(?:tell me|what|how|does|is there|any)\b/.test(b)) return false;
  if (/\b(?:recommend|looking for (?:a|an|something)|i need (?:a|an|something)|something (?:that|good|for|with)|know the features)\b/.test(b)) return false;
  return !/confirm/i.test(String(reply || ""));
}

const CONVERSATION_LEGEND = [
  "- `ROBOTIC_REPEAT_LINE`: the reply opened with a canned \"Happy to go over that once more\" prefix.",
  "- `DUPLICATE_SENTENCE` / `BROKEN_SENTENCE`: the same sentence twice in one reply, or a car description with no verb.",
  "- `COMMON_WORD_AS_NAME` / `NAME_NOT_GIVEN_BY_CALLER`: an everyday word (\"Flexible\") was used as a name, or the AI used a name the caller never gave on this call.",
  "- `COUNTEROFFER_TREATED_AS_BUDGET`: a price counteroffer was answered with a budget search.",
  "- `DOCUMENTS_NOT_ANSWERED` / `APPRAISAL_TIME_NOT_ANSWERED`: \"What documents should I bring?\" or \"How long does the appraisal take?\" got the wrong answer.",
  "- `GIVEN_TIME_IGNORED`: the caller named a visit time and the AI asked for a time or offered another one.",
  "- `AI_PRETENDS_TO_BE_STAFF`: the AI said \"ask for me\".",
  "- `GOODBYE_PITCHED`: the caller said goodbye and the AI pitched or kept asking questions.",
  "- `LOST_VEHICLE_CONTEXT`: a car was already being discussed and the AI asked which car the caller wanted.",
  "- `CONDITION_CLAIM`: the AI invented a condition or quality claim instead of saying the team will confirm.",
  "- `AFTER_HOURS_CLOSING_NOT_GOODBYE`: after hours, the caller said thank you or that's all and the AI did not say goodbye and hang up.",
  "- `FUTURE_INVENTORY_LINE_MISUSED`: \"I can't say when we'll get one\" was used when the caller did not ask about future or incoming inventory.",
  "- `ADDRESS_NOT_GIVEN`: the caller asked for the store address and the reply did not give it.",
  "- `NUMBER_NOT_CONFIRMED`: the AI refused the caller's number or did not confirm the caller-ID number.",
  "- `INVENTORY_ALERT_NOTE_MISSING`: the AI promised a text when a car comes in, but no lead note and inbox message were saved with the wanted vehicle, body style, and budget.",
];

module.exports = {
  CONVERSATION_LEGEND,
  conversationIssues,
  specNotDeferred,
  placeholderLeak,
  statedPrices,
  buyerAskedBestPrice,
  priceIssues,
  clockTimes,
  hoursIssues,
  hallucinatedFact,
  sameMakeNotOffered,
  visitTimeMissing,
  pushyVisitPitch,
  lostVehicleContext,
  conditionClaim,
  afterHoursClosingMissed,
  futureInventoryMisapplied,
  addressNotGiven,
  numberNotConfirmed,
  spanishWordingError,
  hasDayAndTime,
  sentenceDay,
  NAME_ASK_RE,
  NUMBER_CONFIRM_RE,
  BOOKING_STEP_RE,
  TEXT_BOOKING_STEP_RE,
  wrongCategoryLabel,
  englishDominant,
  LANGUAGE_REQUEST_RE,
  ANY_GREETING_RE,
  correctedName,
  nameCorrectionNotRepeated,
};
