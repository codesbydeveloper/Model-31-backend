/**
 * Run 6 audit rules shared by the voice and SMS/email simulators.
 * Written independently of the code under test (own number / time parsing) so a bug in a fix
 * cannot hide itself from the audit.
 *
 *   BELOW_FLOOR_QUOTE / FLOOR_PRICE_LEAKED_TO_REGULAR_BUYER  — digit AND spoken-word prices
 *   WRONG_BUSINESS_HOURS     — hours stated or visit times offered outside the dealer's real hours / closed days
 *   PLACEHOLDER_LEAK         — any [ ... ] template text
 *   HALLUCINATED_VEHICLE_FACT — warranty / owners / accident / "brand-new" claims not in the inventory data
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

/** Any vehicle fact that is not in the inventory data (all sim cars are Pre-Owned with real miles). */
function hallucinatedFact(text) {
  return sentences(text).some(
    (s) => FACT_CLAIM_RE.test(s) && !FACT_HEDGE_RE.test(s) && !/\?\s*$/.test(s)
  );
}

// ---------------------------------------------------------------- Spanish wording
const SPANISH_WORDING_RE = /(ientos|\buno|\bun)\s+millas\b|fuera de la puerta/i;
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
  const src = fold(text);
  const hasDay = /\b(today|tomorrow|hoy|manana|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/.test(src);
  return hasDay && clockTimes(text).length > 0;
}

module.exports = {
  placeholderLeak,
  statedPrices,
  buyerAskedBestPrice,
  priceIssues,
  clockTimes,
  hoursIssues,
  hallucinatedFact,
  spanishWordingError,
  hasDayAndTime,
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
