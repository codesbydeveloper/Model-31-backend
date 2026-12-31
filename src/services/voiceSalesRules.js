/**
 * Voice sales rules: financing, trade-in / payoff, vehicle history, and two questions in one breath.
 */
const pool = require("../config/database");
const { asksStoreHours, storeHoursAnswer, hoursFromDealer } = require("./dealerHours");
const {
  loadLiveInventory,
  loadPinnedRow,
  tokenize,
  namesVehicle,
  namesSomeCar,
  asksForModel,
  sameMakeFirst,
  requestedCategories,
  rowCategory,
  categoryInfoFor,
  splitDismissed,
} = require("./brain/inventoryMatchService");
const voiceBrowse = require("./voiceBrowse");
const { speakPricesInSpanish, speakMilesInSpanish } = require("./voiceSpanish");
const { sanitizeVoiceOutput } = require("./brain/voicePromptLayer");
const { wantsAppointment } = require("./voiceAppointmentService");
const { LENDERS_EN, LENDERS_ES, FACT_CONFIRM_EN, FACT_CONFIRM_ES, historyFacts } = require("./model31ComplianceGuard");
const { asksSpec, specAnswer, specFacts, specKeys, SPEC_CONFIRM_EN, SPEC_CONFIRM_ES } = require("./vehicleSpecs");

function fold(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

const words = (t) => String(t || "").trim().split(/\s+/).filter(Boolean).length;
const money = (n) => `$${Math.round(Number(n)).toLocaleString("en-US")}`;
const label = (r) => [r.year, r.make, r.model].filter(Boolean).join(" ") || String(r.vehicle || "");

const FINANCE_ASK_RE =
  /\b(monthly|a month|per month|payments?|apr|interest rates?|financ\w*|bad credit|no credit|poor credit|credit score|my credit|credit approval|itin|loan|lease|leasing|down payment|put \S+ down|zero down|co-?signers?|cosigner|cofirmante|mensual\w*|al mes|por mes|la letra|credito|prestamo|enganche|pago inicial|tasa de interes|intereses)\b/;
const NO_FINANCE_RE = /\b(credit card|tarjeta de credito|no financing|don'?t need financing|paying cash|pay cash|in cash|de contado)\b/;
const PAYOFF_ASK_RE =
  /\b(pay[\s-]?off|pay (?:it |that )?off|negative equity|upside[\s-]?down|underwater|still owe|i owe|owe on|owe about|owe around|owed|loan balance|remaining balance|debo (?:\$?\d|unos|como|todavia|dinero|plata|en|del|de la)|todavia debo|saldo|equidad negativa|liquidar)\b/;
const TRADE_ASK_RE =
  /\b(trade[\s-]?in|to trade|my trade|trade (?:it|my|in|that)|trading (?:in|it|my)|(?:might|could|would|will|can|i'?ll|i'?d|gonna|want to|wanna|maybe) trade|for (?:a )?trade|as a trade|intercambio|a cuenta|cuanto me dan|cuanto vale mi)\b/;
const NO_TRADE_RE = /\b(no|don't|do not|without|not|won't)\b[^.?!]{0,15}\btrade|\bno tengo\b[^.?!]{0,15}\b(trade|intercambio)/;
const HISTORY_ASK_RE =
  /\b(carfax|autocheck|title|warrant(?:y|ies)|accidents?|previous owners?|prior owners?|how many owners|one owner|vehicle history|service records?|salvage|rebuilt|titulo|garantia\w*|accidentes?|duenos|historial)\b/;
const FEE_TITLE_RE = /\b(tax|taxes|tag|fees?|impuestos)\b[^.?!]{0,20}\b(title|titulo)\b|\b(title|titulo) (?:fees?|and (?:tax|tag))\b/;
const PHONE_ASK_RE = /\b(my (?:phone )?number|phone number|how do you know|on file|mi numero|numero de telefono|como sabe)\b/;
const ADDRESS_ASK_RE = /\b(address|where are you|where is (?:the|your) (?:store|dealership|lot)|located|location|directions|direccion|donde (?:estan|quedan|queda)|ubicacion|como llego)\b/;
const PRICE_ASK_RE = /\b(price|cost|costs|how much|precio|cuanto (?:cuesta|vale|es|sale)|cuanto)\b/;
const MILES_ASK_RE = /\b(miles|mileage|millas|millaje|kilometraje)\b/;
const INVENTORY_ASK_RE =
  /\b(do you (?:guys |all )?(?:still )?have|have you got|you got|you have any|got any|any|in stock|available|carry|sell|tienen|tiene|hay|venden|disponibles?)\b/;
const QUESTION_RE =
  /\?|¿|^\W*(?:and |also |so |y )?(?:what|how|do|does|did|is|are|can|could|will|would|where|when|which|have|any|tell me|que|como|cuanto|cuanta|cuantas|cuantos|tienen|tiene|hay|donde|cuando|cual|cuales|puedo|puede|aceptan|me puede|a que hora|hasta que hora)\b/;
const LEAVE_TO_BRAIN_RE =
  /\b(appointment|calendar|booked|scheduled|test drive|cita|agendar|my name|me llamo|mi nombre|best price|bottom line|lowest|discount|negotiate|otd|out[\s-]the[\s-]door|mejor precio|descuento|spanish|espanol|english|ingles|goodbye|bye|adios)\b/;

function pluralMakes(text) {
  return String(text || "").replace(
    /\b(honda|toyota|ford|nissan|kia|mazda|hyundai|jeep|dodge|chevy|chevrolet|bmw|lexus|subaru|volkswagen|tesla|audi|acura|buick|cadillac|ram|gmc|infiniti|volvo)s\b/gi,
    "$1"
  );
}

function carTokens(text) {
  return tokenize(splitDismissed(pluralMakes(text)).kept);
}

const APPRAISAL_TIME_RE =
  /\b(?:how long|how much time|how many (?:minutes|hours)|cuanto (?:tiempo|tarda|demora|dura)|cuanto se tarda)\b[^?]*\b(?:apprais\w*|trade[\s-]?in|evaluat\w*|inspection|tasacion|avaluo|evaluacion|intercambio)\b|\b(?:apprais\w*|trade[\s-]?in|tasacion|avaluo|evaluacion)\b[^?]*\b(?:how long|cuanto (?:tiempo|tarda|demora|dura))\b/;
const DOCUMENTS_ASK_RE =
  /\b(?:what|which)\s+(?:documents?|documentation|paperwork|papers|id|identification)\s+(?:do|should|will|would|must)\s+(?:i|we)\b|\b(?:what|which)\s+(?:kind of |type of )?(?:documents?|documentation|paperwork|papers)\b|\b(?:documents?|documentation|paperwork|papers)\s+(?:do|should|will|would|must)\s+(?:i|we)\s+(?:need|bring|have)\b|\bwhat\s+(?:do|should|will|would|must|can)\s+(?:i|we)\s+(?:need to\s+|have to\s+)?bring\b|\b(?:do|should)\s+(?:i|we)\s+(?:need to\s+|have to\s+)?bring\s+(?:anything|something|any)\b|\banything (?:specific |else |in particular )?(?:i|we) (?:should|need to|have to|must) bring\b|\b(?:need|have) to bring (?:anything|something)\b|\bwhat (?:i|we) (?:should|need to|have to) bring\b|\bwhat to bring\b|\b(?:que|cuales)\s+(?:documentos|documentacion|papeles)\b|\bque\s+(?:debo|tengo que|necesito|hay que|puedo|deberia)\s+(?:traer|llevar)\b|\bnecesito (?:traer|llevar)\b/;
const APPRAISAL_CONTEXT_RE = /\b(apprais\w*|trade|trading|intercambio|a cuenta|tasacion|avaluo|evaluacion)\b/;

function asksDocuments(text) {
  return DOCUMENTS_ASK_RE.test(fold(text));
}

function documentsLine(text, lang) {
  return salesTopic(text) === "trade" ? tradeLine(text, lang) : lang === "es" ? DOCUMENTS_ES : DOCUMENTS_EN;
}

function salesTopic(text) {
  const src = fold(text);
  if (APPRAISAL_TIME_RE.test(src) || /\b(?:apprais\w*|trade[\s-]?in)\b[^.?!]*\b(?:take long|takes? (?:a while|long))\b/.test(src)) return "appraisalTime";
  if (DOCUMENTS_ASK_RE.test(src)) return APPRAISAL_CONTEXT_RE.test(src) && !NO_TRADE_RE.test(src) ? "trade" : "documents";
  if ((PAYOFF_ASK_RE.test(src) || TRADE_ASK_RE.test(src)) && !NO_TRADE_RE.test(src)) return "trade";
  if (/\b(appraisal|trade)\b/.test(src) && BRING_ASK_RE.test(src) && !NO_TRADE_RE.test(src)) return "trade";
  if (FINANCE_ASK_RE.test(src) && !NO_FINANCE_RE.test(src)) return "finance";
  if (HISTORY_ASK_RE.test(src) && !FEE_TITLE_RE.test(src) && !BRING_ASK_RE.test(src)) return "history";
  if (/\b(past (?:repairs?|issues?|damage)|major repairs?|damage history|any damage|flood|mechanical issues?|condition|serviced|service history|maintained|maintenance|reparaciones|danos|condicion)\b/.test(src)) return "history";
  if (asksSpec(text, { namesCar: namesSomeCar(carTokens(text)) })) return "specs";
  return "";
}

function topicOf(text) {
  const src = fold(text);
  if (asksStoreHours(text) || /\b(how late|what time (?:do|are) you|are you open|close tonight|open tonight|a que hora (?:abren|cierran))\b/.test(src)) {
    return "hours";
  }
  const sales = salesTopic(text);
  if (sales) return sales;
  if (PHONE_ASK_RE.test(src)) return "phone";
  if (ADDRESS_ASK_RE.test(src)) return "address";
  const budget = voiceBrowse.budgetAsk(text);
  if (budget) return "inventory";
  if (MILES_ASK_RE.test(src) && PRICE_ASK_RE.test(src)) return "priceMiles";
  if (MILES_ASK_RE.test(src)) return "miles";
  if (PRICE_ASK_RE.test(src)) return "price";
  if (voiceBrowse.isBrowseAsk(text)) return "inventory";
  const car = namesSomeCar(carTokens(text)) || requestedCategories(text).length > 0;
  if (car && INVENTORY_ASK_RE.test(src)) return "inventory";
  return "";
}

const isQuestion = (part) => QUESTION_RE.test(fold(part));

/** Split "What time do you close and do you have Hondas?" into its questions. */
function splitQuestions(text) {
  const src = String(text || "").trim();
  return src
    .split(/(?<=[?.!])\s+|;\s*|,?\s+(?:and also|also|and then|and|plus|y tambien|y también|y ademas|y además|tambien|también|y)\s+(?=(?:do|does|did|is|are|what|how|can|could|will|would|where|when|which|have|you|any|tell|que|qué|cuanto|cuánto|cuanta|cuánta|cuantas|cuántas|tienen|tiene|a que|a qué|donde|dónde|puedo|puede|hay|cual|cuál|aceptan|me puede|¿))/i)
    .map((p) => p.trim())
    .filter((p) => words(p) >= 2);
}

function leaveToBrain(text) {
  const src = fold(text);
  return LEAVE_TO_BRAIN_RE.test(src) || wantsAppointment(text);
}

/** Two different questions in one caller turn, or null. */
function doubleQuestion(text) {
  if (leaveToBrain(text)) return null;
  const pair = splitPair(text);
  if (pair || !asksStoreHours(text)) return pair;
  {
    // "What are your hours, and the price of the Civic?" / unpunctuated speech.
    const parts = String(text || "")
      .split(/,\s*|\s+(?:and|also|plus|y|tambien|también)\s+|\s+(?=(?:do you (?:guys )?(?:have|carry|sell|take|offer)|how much|what(?:'s| is) the|tienen|cuanto|cuánto)\b)/i)
      .map((p) => p.trim())
      .filter((p) => words(p) >= 2);
    const known = parts.map((part) => ({ topic: topicOf(part), part })).filter((p) => p.topic);
    const hours = known.find((p) => p.topic === "hours");
    const other = known.find((p) => p.topic !== "hours");
    if (!hours || !other) return null;
    return known.indexOf(hours) < known.indexOf(other) ? [hours, other] : [other, hours];
  }
}

function splitPair(text) {
  const parts = splitQuestions(text);
  if (parts.length < 2) return null;
  const found = [];
  for (const part of parts) {
    const topic = topicOf(part);
    // The first half of "... and do you have Hondas?" has no question mark of its own.
    const stated = topic === "trade" || (topic && /\b(i want to know|i'd like to know|tell me|quiero saber|digame)\b/.test(fold(part)));
    if (!isQuestion(part) && !stated) continue;
    if (topic && found.some((f) => f.topic === topic)) continue;
    found.push({ topic, part });
  }
  if (found.length < 2) return null;
  const known = found.filter((f) => f.topic);
  const pair = known.length >= 2 ? known.slice(0, 2) : found.slice(0, 2);
  const topics = pair.map((p) => p.topic);
  if (!topics.some(Boolean)) return null;
  const set = new Set(topics);
  // Price and miles of the same car are already answered together.
  if ((set.has("price") && set.has("miles")) || (set.has("priceMiles") && (set.has("price") || set.has("miles")))) return null;
  // "Do you have a Civic? How much is it?" is one car question.
  if (set.has("inventory") && (set.has("price") || set.has("miles") || set.has("priceMiles"))) return null;
  // An unknown second half is only combined with the hours shortcut.
  if (topics.includes("") && !set.has("hours")) return null;
  return pair;
}

function financeLine(lang, text = "") {
  if (/\b(co-?signers?|cosigner|cofirmante)\b/.test(fold(text))) {
    return lang === "es"
      ? "Nuestro equipo de financiamiento revisa eso con usted en persona."
      : "Our finance team will go over that with you in person.";
  }
  return lang === "es" ? LENDERS_ES : LENDERS_EN;
}

const BRING_ASK_RE = /\b(what (?:do i|should i|will i|would i|to) (?:need to )?(?:bring|have)|what (?:documents?|paperwork|papers)|documents?|documentation|paperwork|need to bring|que (?:debo|tengo que|necesito) (?:traer|llevar)|documentos|documentacion|papeles)\b/;

function tradeLine(text, lang) {
  const src = fold(text);
  if ((BRING_ASK_RE.test(src) || DOCUMENTS_ASK_RE.test(src)) && !PAYOFF_ASK_RE.test(src)) {
    return lang === "es"
      ? "Para el intercambio traiga su licencia, el título o la información del préstamo y el registro; nuestro equipo lo evalúa en persona."
      : "For your trade-in, bring your driver's license, the title or loan details and the registration; our team will appraise it in person.";
  }
  const payoff = PAYOFF_ASK_RE.test(src);
  if (lang === "es") {
    return payoff
      ? "Sí podemos revisar su intercambio aunque tenga saldo; nuestro equipo lo evalúa en persona y le explica las opciones."
      : "No doy valores de intercambio por teléfono; nuestro equipo lo evalúa en persona.";
  }
  return payoff
    ? "We can still look at your trade-in with a loan balance; our team will appraise it in person and go over your options."
    : "I can't quote a trade-in value over the phone, but our team will appraise it in person.";
}

function historyLine(text, lang, row) {
  const es = lang === "es";
  const facts = historyFacts(row);
  const src = fold(text);
  const wanted = [];
  if (/\b(warrant\w*|garantia\w*)\b/.test(src)) wanted.push(["warranty", es ? "Garantía" : "Warranty"]);
  if (/\b(title|titulo|salvage|rebuilt)\b/.test(src)) wanted.push(["title", es ? "Título" : "Title"]);
  if (!wanted.length || /\b(carfax|autocheck|accident\w*|owners?|duenos|history|historial|service records?)\b/.test(src)) {
    wanted.push(["carfax", "Carfax"]);
  }
  if (wanted.every(([k]) => facts[k])) {
    return wanted.map(([k, name]) => `${name}: ${facts[k].replace(/[.!?]+$/, "")}`).join("; ") + ".";
  }
  if (wanted.some(([k]) => k === "warranty")) return es ? SPEC_CONFIRM_ES : SPEC_CONFIRM_EN;
  if (/\b(condition|serviced|service history|maintained|maintenance|condicion)\b/.test(src)) {
    const miles = Number(row?.mileage) > 0 ? Number(row.mileage).toLocaleString("en-US") : "";
    const confirm = es ? "Nuestro equipo confirma la condición." : "Our team will confirm the condition.";
    if (miles && /\b(miles|mileage|millas|millaje)\b/.test(src)) {
      return es ? `Tiene ${miles} millas. ${confirm}` : `It has ${miles} miles. ${confirm}`;
    }
    return confirm;
  }
  return es ? FACT_CONFIRM_ES : FACT_CONFIRM_EN;
}

const DOCUMENTS_EN = "Please bring your driver's license, proof of income and proof of insurance, plus your trade-in papers if you're trading in a car.";
const DOCUMENTS_ES = "Traiga su licencia de conducir, comprobante de ingresos y comprobante de seguro, y los papeles de su intercambio si va a entregar un carro.";
const APPRAISAL_TIME_EN = "Our team will go over the appraisal with you in person.";
const APPRAISAL_TIME_ES = "Nuestro equipo revisa la evaluación con usted en persona.";

function salesLine(topic, text, lang, row) {
  if (topic === "documents") return lang === "es" ? DOCUMENTS_ES : DOCUMENTS_EN;
  if (topic === "appraisalTime") return lang === "es" ? APPRAISAL_TIME_ES : APPRAISAL_TIME_EN;
  if (topic === "trade") return tradeLine(text, lang);
  if (topic === "finance") return financeLine(lang, text);
  if (topic === "history") return historyLine(text, lang, row);
  if (topic === "specs") return specAnswer(text, row, lang);
  return "";
}

function namedIn(rows, text) {
  const tokens = carTokens(text);
  const need = asksForModel(tokens) ? 2 : 1;
  let named = rows.filter((r) => namesVehicle(r, tokens) >= need);
  const years = voiceBrowse.askedYears(text);
  if (years.length) named = named.filter((r) => years.includes(Number(r.year)));
  return named;
}

async function currentCar(dealer, lead, rows, ...texts) {
  for (const t of texts) {
    const hit = namedIn(rows, t)[0];
    if (hit) return hit;
  }
  const pinned = await loadPinnedRow(dealer.id, lead?.id);
  if (pinned) return pinned;
  return lead?.vehicle ? namedIn(rows, lead.vehicle)[0] || null : null;
}

/** Deterministic answer for a financing, trade-in or vehicle history question. */
async function salesRuleAnswer({ dealer, lead, text, lang }) {
  const topic = salesTopic(text);
  const visitPrep = topic === "documents" || topic === "appraisalTime" || (topic === "trade" && asksDocuments(text));
  if (!topic || (!visitPrep && leaveToBrain(text))) return null;
  const rows = await loadLiveInventory(dealer.id);
  // A trade-in car is the buyer's own, so it never becomes the car being shopped.
  const named = topic === "trade" || visitPrep ? null : namedIn(rows, text)[0] || null;
  const row = named || (await currentCar(dealer, lead, rows));
  let reply = salesLine(topic, text, lang, row);
  if (topic === "specs") {
    if (!named && namesSomeCar(carTokens(text))) return null;
    // Only a real price / miles question adds those facts ("That's a good price, but what features...?" does not).
    const src = fold(text).replace(/^.*?\b(?:but|pero)\b/, "");
    const wantsPrice = /\b(how much|what(?:'s| is) (?:the |its )?(?:price|cost)|(?:price|cost) (?:of|and|for)|(?:and|plus) (?:the |its )?(?:price|cost)|cuanto (?:cuesta|vale|es|sale)|(?:precio) (?:de|y)|y (?:el )?precio|cual es (?:el |su )?precio)\b/.test(src) &&
      !/\bhow much (?:can|does|will|would) (?:it|that|this|the \w+) (?:tow|haul|pull|carry)\b/.test(src);
    const wantsMiles = /\b(how many miles|(?:what(?:'s| is)|and) (?:the |its )?mileage|mileage (?:and|on)|cuantas millas|(?:y|cual es) (?:el )?(?:millaje|kilometraje))\b/.test(src) &&
      !/\b(gas mileage|miles per gallon|millas por galon)\b/.test(src);
    if (row && (wantsPrice || wantsMiles)) {
      const es = lang === "es";
      const price = wantsPrice ? voiceBrowse.quotePrice(row) : 0;
      const miles = wantsMiles && Number(row.mileage) > 0 ? Number(row.mileage).toLocaleString("en-US") : "";
      let facts = "";
      if (price && miles) {
        facts = es ? `El ${label(row)} tiene ${miles} millas y cuesta ${money(price)}, más impuestos.`
          : `The ${label(row)} has ${miles} miles and is ${money(price)}, plus tax and dealer fees.`;
      } else if (price) {
        facts = es ? `El ${label(row)} cuesta ${money(price)}, más impuestos.` : `The ${label(row)} is ${money(price)}, plus tax and dealer fees.`;
      } else if (miles) {
        facts = es ? `El ${label(row)} tiene ${miles} millas.` : `The ${label(row)} has ${miles} miles.`;
      }
      if (facts) reply = finish(`${facts} ${reply}`, lang);
    }
  }
  if ((topic === "history" || topic === "specs") && [FACT_CONFIRM_EN, FACT_CONFIRM_ES, SPEC_CONFIRM_EN, SPEC_CONFIRM_ES].includes(reply)) {
    reply += lang === "es" ? " ¿Quiere venir a verlo?" : " Want to come take a look?";
  }
  return { reply: sanitizeVoiceOutput(reply), topic, car: named };
}

function carBit(r, es, { miles = false, price = true } = {}) {
  const p = price ? voiceBrowse.quotePrice(r) : 0;
  const m = miles && Number(r.mileage) > 0 ? ` ${es ? "con" : "with"} ${Number(r.mileage).toLocaleString("en-US")} ${es ? "millas" : "miles"}` : "";
  if (!p) return `${label(r)}${m}`;
  return es ? `${label(r)}${m} en ${money(p)}` : `${label(r)}${m} at ${money(p)}`;
}

function withFees(sentence, es) {
  if (!/\$/.test(sentence)) return sentence;
  return sentence.replace(/\.$/, es ? ", más impuestos." : ", plus tax and dealer fees.");
}

async function dealerAddress(dealerId) {
  try {
    const [rows] = await pool.query(`SELECT address, city, state FROM dealerships WHERE id = ? LIMIT 1`, [dealerId]);
    const r = rows[0] || {};
    return [r.address, r.city, r.state].filter(Boolean).join(", ");
  } catch {
    return "";
  }
}

function hoursLine(dealer, part, lang) {
  const line = storeHoursAnswer(hoursFromDealer(dealer), dealer.timezone, lang, new Date(), part);
  const sentences = line.split(/(?<=[.!?])\s+/);
  const src = fold(part);
  const general = /\b(hours|horario)\b/.test(src) && !/\b(today|tonight|tomorrow|hoy|manana|now)\b/.test(src);
  const closing = /\b(close|closing|how late|cierran|hasta que hora)\b/.test(src);
  if (general || (closing && /^(Our hours are|Nuestro horario es)/.test(sentences[0]))) return sentences[0];
  return sentences.find((s) => !/^(Our hours are|Nuestro horario es)/.test(s)) || sentences[0];
}

async function answerPart({ dealer, lead, topic, part, other, rows, lang, showPrice, limit = 2 }) {
  const es = lang === "es";
  switch (topic) {
    case "hours":
      return { text: hoursLine(dealer, part, lang) };
    case "finance":
    case "trade":
    case "documents":
    case "appraisalTime":
      return { text: salesLine(topic, part, lang) };
    case "history": {
      const row = await currentCar(dealer, lead, rows, part, other);
      return { text: historyLine(part, lang, row), cars: namedIn(rows, part).slice(0, 1) };
    }
    case "specs": {
      const row = await currentCar(dealer, lead, rows, part, other);
      return { text: specAnswer(part, row, lang), cars: namedIn(rows, part).slice(0, 1) };
    }
    case "phone": {
      const digits = String(lead?.customerPhone || "").replace(/\D/g, "");
      if (digits.length < 4) return { text: es ? "No tengo su número todavía." : "I don't have your number yet." };
      return { text: es ? `Sí, veo su número que termina en ${digits.slice(-4)}.` : `Yes, I see your number ending in ${digits.slice(-4)}.` };
    }
    case "address": {
      const addr = await dealerAddress(dealer.id);
      if (!addr) return { text: es ? "Nuestro equipo le confirma la dirección." : "Our team will confirm our address." };
      return { text: es ? `Estamos en ${addr}.` : `We're at ${addr}.` };
    }
    case "price":
    case "miles":
    case "priceMiles": {
      if (namesSomeCar(carTokens(part)) && !namedIn(rows, part).length) {
        return { text: es ? "Ese carro no lo tenemos ahora." : "We don't have that car right now." };
      }
      const car = await currentCar(dealer, lead, rows, part, other);
      if (!car) return { text: es ? "¿De qué carro quiere saber?" : "Which car are you asking about?" };
      const price = voiceBrowse.quotePrice(car);
      const miles = Number(car.mileage) > 0 ? Number(car.mileage).toLocaleString("en-US") : "";
      let line;
      if (topic === "miles" || !price) {
        line = miles
          ? es ? `El ${label(car)} tiene ${miles} millas.` : `The ${label(car)} has ${miles} miles.`
          : es ? FACT_CONFIRM_ES : FACT_CONFIRM_EN;
      } else {
        const extra = topic === "priceMiles" && miles ? (es ? ` y tiene ${miles} millas` : ` and has ${miles} miles`) : "";
        line = es
          ? `El ${label(car)} cuesta ${money(price)}, más impuestos${extra}.`
          : `The ${label(car)} is ${money(price)}, plus tax and dealer fees${extra}.`;
      }
      return { text: line, cars: [car] };
    }
    case "inventory": {
      const budget = voiceBrowse.budgetAsk(part);
      const cats = requestedCategories(part);
      const askedCar = namesSomeCar(carTokens(part));
      let list = askedCar ? namedIn(rows, part) : rows.filter((r) => !cats.length || cats.includes(rowCategory(r)));
      if (budget) list = list.filter((r) => voiceBrowse.quotePrice(r) > 0 && voiceBrowse.quotePrice(r) <= budget);
      if (!list.length) {
        const priced = rows.filter((r) => voiceBrowse.quotePrice(r) > 0);
        const alt = (askedCar ? sameMakeFirst(priced, carTokens(part)) : priced)[0];
        const what = cats.length ? categoryInfoFor([], cats)[es ? "es" : "en"] : es ? "ese carro" : "that one";
        const none = es ? `No tenemos ${what} ahora` : `We don't have ${what} right now`;
        if (!alt) return { text: `${none}.` };
        const bit = carBit(alt, es, { price: showPrice });
        return { text: withFees(es ? `${none}, pero tenemos un ${bit}.` : `${none}, but we have a ${bit}.`, es), cars: [alt] };
      }
      // One of each make first, so "Hondas or Toyotas" covers both.
      const seen = new Set();
      const picked = [];
      for (const r of list) {
        const key = String(r.make || "").toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          picked.push(r);
        }
        if (picked.length === limit) break;
      }
      const bits = picked.map((r) => `${es ? "un" : "a"} ${carBit(r, es, { price: showPrice })}`);
      return { text: withFees(es ? `Tenemos ${bits.join(" y ")}.` : `We have ${bits.join(" and ")}.`, es), cars: picked };
    }
    default:
      return { text: "" };
  }
}

function finish(text, lang) {
  const clean = sanitizeVoiceOutput(text);
  return lang === "es" ? speakMilesInSpanish(speakPricesInSpanish(clean)) : clean;
}

/**
 * Answer both halves of a double question, one sentence each, within 45 words.
 * answerOther(part) supplies the reply for an unknown second half next to an hours question.
 */
async function doubleQuestionAnswer({ dealer, lead, text, lang, answerOther }) {
  const pair = doubleQuestion(text);
  if (!pair) return null;
  const rows = await loadLiveInventory(dealer.id);
  const showPrice = !(pair.some((p) => p.topic === "phone") && !PRICE_ASK_RE.test(fold(text)) && !MILES_ASK_RE.test(fold(text)));
  const otherReplies = {};
  for (const [i, q] of pair.entries()) {
    if (q.topic) continue;
    if (!answerOther) return null;
    const raw = String((await answerOther(q.part)) || "").trim();
    const sentences = raw.split(/(?<=[.!?])\s+/).filter(Boolean);
    otherReplies[i] = sentences.find((s) => !/\?$/.test(s)) || sentences[0] || "";
    if (!otherReplies[i]) return null;
  }
  for (const limit of [2, 1]) {
    const answers = [];
    const cars = [];
    for (const [i, q] of pair.entries()) {
      if (!q.topic) {
        answers.push(otherReplies[i]);
        continue;
      }
      const res = await answerPart({ dealer, lead, ...q, other: pair[1 - i].part, rows, lang, showPrice, limit });
      if (!res.text) return null;
      answers.push(finish(res.text, lang));
      cars.push(...(res.cars || []));
    }
    const unique = answers.filter((a, i) => answers.indexOf(a) === i);
    if (unique.length === 1 && [SPEC_CONFIRM_EN, SPEC_CONFIRM_ES, FACT_CONFIRM_EN, FACT_CONFIRM_ES].includes(unique[0])) {
      unique.push(lang === "es" ? "¿Quiere venir a verlo?" : "Want to come take a look?");
    }
    const reply = sanitizeVoiceOutput(unique.join(" "));
    if (words(reply) <= voiceBrowse.MAX_WORDS) return { reply, cars };
  }
  return null;
}

const STORE_ADDRESS_RE =
  /\b(your address|the address|store address|dealership'?s? address|what'?s the address|where are you(?: guys| all)?(?: located)?|where'?s (?:the|your) (?:store|dealership|lot|showroom)|where is (?:the|your) (?:store|dealership|lot|showroom)|your location|directions|su direccion|la direccion|donde (?:estan|quedan|queda|se encuentran)|ubicacion|como llego)\b/;

function asksAddress(text) {
  const src = fold(text);
  return STORE_ADDRESS_RE.test(src) && !/\b(e-?mail|my address|mi direccion|correo)\b/.test(src) && !leaveToBrain(text);
}

async function addressAnswer({ dealer, lang }) {
  const addr = await dealerAddress(dealer.id);
  if (!addr) return "";
  return sanitizeVoiceOutput(
    lang === "es" ? `Estamos en ${addr}. ¿Quiere agendar una visita?` : `We're at ${addr}. Want to set up a visit?`
  );
}

const COMPARE_RE =
  /\b(difference between|differences between|compare|comparing|comparison|compared (?:to|with)|versus|vs\.?|which (?:one )?(?:has|is) (?:the )?(?:lower|lowest|fewer|fewest|less|cheaper|cheapest|newer|newest|better)|which one (?:is|has)|between the .+ and|diferencia entre|compar\w*|cual (?:tiene|es) (?:menos|mas))\b/;
const SPEC_ASK_RE =
  /\b(tow(?:ing)?|horsepower|hp|engine|mpg|fuel|gas mileage|features?|safety|seating|seats|cargo|space|payload|transmission|drivetrain|motor|caballos|gasolina|remolc\w*|caracteristicas|seguridad|asientos|espacio)\b/;

function asksComparison(text) {
  const src = fold(text);
  const topic = salesTopic(text);
  return COMPARE_RE.test(src) && (!topic || topic === "specs") && !leaveToBrain(text) && !splitDismissed(text).dismissed;
}

const trimKey = (t) => fold(t).replace(/[^a-z0-9]/g, "");

/** The two cars a caller wants compared, by model or by trim ("the XLT and LT trucks"). */
function comparedCars(rows, text) {
  const src = fold(text);
  const cats = requestedCategories(text);
  const pool_ = cats.length ? rows.filter((r) => cats.includes(rowCategory(r))) : rows;
  const tokens = carTokens(text);
  const wordsIn = (src.match(/[a-z0-9]+(?:-[a-z0-9]+)?/g) || []).map(trimKey);
  const trims = [...new Set(pool_.map((r) => trimKey(r.trim)).filter((t) => t && wordsIn.includes(t)))];
  const models = pool_.filter((r) => namesVehicle(r, tokens) === 2);
  const distinct = [];
  for (const r of models) {
    if (distinct.some((d) => fold(d.model) === fold(r.model))) continue;
    const same = models.filter((m) => fold(m.model) === fold(r.model));
    distinct.push(same.find((m) => trims.includes(trimKey(m.trim))) || r);
  }
  if (distinct.length >= 2) return distinct.slice(0, 2);
  if (trims.length >= 2) {
    const picked = [];
    for (const t of trims) {
      const options = pool_.filter((r) => trimKey(r.trim) === t && !picked.includes(r));
      const hit = options.find((r) => namesVehicle(r, tokens) > 0) || options[0];
      if (hit) picked.push(hit);
    }
    if (picked.length >= 2) return picked.slice(0, 2);
  }
  return [];
}

async function comparisonAnswer({ dealer, text, lang }) {
  if (!asksComparison(text)) return null;
  const rows = await loadLiveInventory(dealer.id);
  const pair = comparedCars(rows, text);
  if (pair.length < 2) return null;
  const es = lang === "es";
  const src = fold(text);
  const full = (r) => [label(r), r.trim].filter(Boolean).join(" ");
  const miles = (r) => (Number(r.mileage) > 0 ? Number(r.mileage).toLocaleString("en-US") : "");
  const bit = (r) => {
    const m = miles(r);
    const p = voiceBrowse.quotePrice(r);
    if (es) return `el ${full(r)}${m ? ` con ${m} millas` : ""}${p ? ` en ${money(p)}` : ""}`;
    return `the ${full(r)}${m ? ` with ${m} miles` : ""}${p ? ` at ${money(p)}` : ""}`;
  };
  const [a, b] = pair;
  const short = (r) => [r.model, r.trim].filter(Boolean).join(" ");
  let verdict;
  const spec = specKeys(text)[0];
  if (spec && specFacts(a)[spec] && specFacts(b)[spec]) {
    verdict = `${short(a)}: ${specFacts(a)[spec]}; ${short(b)}: ${specFacts(b)[spec]}.`;
  } else if ((spec || SPEC_ASK_RE.test(src)) && (!MILES_ASK_RE.test(src) || spec === "mpg")) {
    verdict = es ? SPEC_CONFIRM_ES : SPEC_CONFIRM_EN;
  } else if (/\b(cheap\w*|less expensive|lower price|barat\w*)\b/.test(src) && voiceBrowse.quotePrice(a) && voiceBrowse.quotePrice(b)) {
    const low = voiceBrowse.quotePrice(a) <= voiceBrowse.quotePrice(b) ? a : b;
    verdict = es ? `El ${short(low)} cuesta menos.` : `The ${short(low)} costs less.`;
  } else if (/\b(newer|newest|mas nuev\w*)\b/.test(src) && Number(a.year) !== Number(b.year)) {
    const n = Number(a.year) > Number(b.year) ? a : b;
    verdict = es ? `El ${short(n)} es más nuevo.` : `The ${short(n)} is newer.`;
  } else if (miles(a) && miles(b) && Number(a.mileage) !== Number(b.mileage)) {
    const low = Number(a.mileage) < Number(b.mileage) ? a : b;
    verdict = es ? `El ${short(low)} tiene menos millas.` : `The ${short(low)} has lower miles.`;
  } else {
    verdict = es ? "¿Cuál le interesa más?" : "Which one interests you more?";
  }
  const first = es ? `Tenemos ${bit(a)} y ${bit(b)}, más impuestos.` : `We have ${bit(a)} and ${bit(b)}, plus tax and dealer fees.`;
  let reply = finish(`${first} ${verdict}`, lang);
  if (words(reply) > voiceBrowse.MAX_WORDS) {
    const slim = (r) => `${short(r)}${miles(r) ? (es ? ` con ${miles(r)} millas` : ` with ${miles(r)} miles`) : ""}${voiceBrowse.quotePrice(r) ? (es ? ` en ${money(voiceBrowse.quotePrice(r))}` : ` at ${money(voiceBrowse.quotePrice(r))}`) : ""}`;
    reply = finish(es ? `Tenemos ${slim(a)} y ${slim(b)}, más impuestos. ${verdict}` : `We have the ${slim(a)} and the ${slim(b)}, plus tax and dealer fees. ${verdict}`, lang);
  }
  if (words(reply) > voiceBrowse.MAX_WORDS) return null;
  return { reply, cars: pair };
}

const ALT_LINES = [
  [DOCUMENTS_EN, "You'll need your license, proof of income and insurance, and any trade-in paperwork if you have a car to trade."],
  [DOCUMENTS_ES, "Necesita su licencia, prueba de ingresos y seguro, y los papeles del intercambio si entrega un carro."],
  [APPRAISAL_TIME_EN, "When you're here, our team will walk you through the appraisal in person."],
  [APPRAISAL_TIME_ES, "Cuando venga, nuestro equipo le explica la evaluación en persona."],
  [tradeLine("what documents", "en"), "Bring your license, registration and the title or loan paperwork for the trade-in appraisal."],
  [tradeLine("documentos", "es"), "Para evaluar el intercambio traiga licencia, registro y el título o los papeles del préstamo."],
  [LENDERS_EN, "I can't give payment or rate numbers over the phone, but we work with several lenders who can review your options in person."],
  [LENDERS_ES, "Por teléfono no doy pagos ni tasas, pero trabajamos con varios prestamistas y en persona revisamos sus opciones."],
  [FACT_CONFIRM_EN, "I don't have that information here, so our team will confirm it with you."],
  [FACT_CONFIRM_ES, "No tengo esa información aquí, así que nuestro equipo se lo confirma."],
  [SPEC_CONFIRM_EN, "I don't have those specs on file, but our team will confirm them with you."],
  [SPEC_CONFIRM_ES, "No tengo esas especificaciones aquí, pero nuestro equipo se las confirma."],
  [tradeLine("", "en"), "Only our team can value your trade-in, and they'll appraise it in person when you come by."],
  [tradeLine("", "es"), "Solo nuestro equipo puede valorar su intercambio, y lo evalúa en persona cuando venga."],
  [tradeLine("payoff", "en"), "A loan balance doesn't stop a trade-in; our team will appraise your car in person and explain the options."],
  [tradeLine("payoff", "es"), "Un saldo pendiente no impide el intercambio; nuestro equipo lo evalúa en persona y le explica las opciones."],
];

/** Fresh wording for a repeated sales-rule answer that keeps every part of it. */
function rephraseRules(reply, lang) {
  let next = String(reply || "");
  for (const [a, b] of ALT_LINES) {
    if (next.includes(a)) next = next.replace(a, b);
    else if (next.includes(b)) next = next.replace(b, a);
  }
  if (next === reply || voiceBrowse.isRepeat(reply, next)) return voiceBrowse.rephrase(reply, lang);
  return words(next) <= voiceBrowse.MAX_WORDS ? next : voiceBrowse.rephrase(reply, lang);
}

module.exports = {
  rephraseRules,
  asksDocuments,
  documentsLine,
  salesTopic,
  topicOf,
  splitQuestions,
  doubleQuestion,
  salesRuleAnswer,
  doubleQuestionAnswer,
  pluralMakes,
  asksAddress,
  addressAnswer,
  dealerAddress,
  asksComparison,
  comparisonAnswer,
};
