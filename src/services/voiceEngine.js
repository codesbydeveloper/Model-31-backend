/**
 * STEP 2/3 shared Voice engine.
 * Carrier adapters stay outside this file.
 * startCall → listen → reply → transfer → hang up.
 * STEP 3: greeting, short spoken replies, same price floor, below-floor transfer offer.
 * Each function returns one action: say_listen, transfer, or hangup.
 */
const { randomUUID } = require("crypto");
const pool = require("../config/database");
const Lead = require("../models/Lead");
const Conversation = require("../models/Conversation");
const { normalizePhone } = require("../utils/smsPhone");
const { isAiPaused } = require("./aiAuthorizationService");
const { shouldSkipAiReply } = require("./collisionGuardService");
const { processConversationalTurn } = require("./brain/model31BrainService");
const { sanitizeVoiceOutput } = require("./brain/voicePromptLayer");
const { getLeadAppointmentSummary } = require("./appointmentReminderService");
const { matchInventory, categoryInfoFor, pinVehicle, clearPinnedVehicle, mapVehicle, loadPinnedRow } = require("./brain/inventoryMatchService");
const voiceBrowse = require("./voiceBrowse");
const voiceSalesRules = require("./voiceSalesRules");
const voicePolish = require("./voiceReplyPolish");
const { normalizeSpokenTime } = require("./smsSalesFlow");
const {
  clampRingSeconds,
  salesLinePhones,
  shouldStaffRingFirst,
  isWithinBusinessHours,
  nextOpeningInfo,
} = require("./voiceAnswerMode");
const { sendBuyerMissedSms, sendCloserCallbackSms } = require("./voiceTransferAlert");
const { finalizeVoiceCall } = require("./voiceCallClose");
const {
  maybeBookVoiceAppointment,
  wantsAppointment,
  asksVisitTime,
  guardVoiceReply,
  parseBookingMemory,
  isRealName,
  extractSpokenName,
} = require("./voiceAppointmentService");
const { classifyConfirmation, buyerAgrees } = require("./bookingGuard");
const {
  getLeadLanguage,
  setLeadLanguage,
  detectAndSaveLeadLanguage,
  detectLanguageRequest,
  isEnglishLanguageRequest,
  isSpanishLanguageRequest,
  offersSpanishSpeaker,
  spanishCallerTag,
} = require("./languageService");
const { removePlaceholders } = require("../utils/placeholderGuard");
const { enforceSpecFacts, specAnswer, specKeys, SPEC_CONFIRM_EN, SPEC_CONFIRM_ES } = require("./vehicleSpecs");
const { asksStoreHours, storeHoursAnswer, hoursFromDealer, describeHours } = require("./dealerHours");
const {
  inventorySpokenAnswerEs,
  speakPricesInSpanish,
  speakMilesInSpanish,
  spelledPricesToDigits,
  SYSTEM_ES,
  missedBuyerSmsEs,
} = require("./voiceSpanish");
const { LANG_PROMPT_FOR_ENGLISH_CALL, LANG_PROMPT_FOR_SPANISH_CALL } = require("./voiceNeural");

// Florida recording disclosure (exact client wording).
const FL_GREETING_EN =
  "Hi, thanks for calling—just a quick heads-up that this call is recorded for quality and accuracy. We want to help you pick the best car for you—what are you looking for today?";
const FL_GREETING_ES =
  "Hola, gracias por llamar; le aviso que esta llamada se graba por calidad y precisión. Queremos ayudarle a elegir el mejor auto para usted—¿qué está buscando hoy?";
const GREETING_MAX_WORDS = 60;
const ES_SWITCH_LINE = FL_GREETING_ES;
const ES_CONTINUE_LINE = "Claro, seguimos en español. ¿En qué le puedo ayudar?";
const EN_SWITCH_LINE = "Sure, let's continue in English. How can I help you today?";

/** Replay the (Spanish) recording disclosure only if the greeting was the last thing said; mid-call just continue. */
async function spanishSwitchLine(leadId) {
  try {
    const [rows] = await pool.query(
      `SELECT message FROM conversation_messages
       WHERE lead_id = ? AND sender_type = 'AI'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [leadId]
    );
    const last = String(rows[0]?.message || "");
    if (!last || last.startsWith(FL_GREETING_EN.slice(0, 40)) || last.startsWith(FL_GREETING_ES.slice(0, 40))) {
      return ES_SWITCH_LINE;
    }
  } catch {
    return ES_CONTINUE_LINE;
  }
  return ES_CONTINUE_LINE;
}
const {
  guardAiReply,
  effectiveQuoteFloor,
  extractQuotedPrices,
  enforceNeverBelowFloor,
} = require("./model31ComplianceGuard");

const PAUSED_LINE = "Our team will help you from here. Please stay on the line.";
const HANGUP_LINE = "Thanks for calling. Goodbye.";
const TRANSFER_LINE = "I will connect you now. Please hold.";
const COUNTEROFFER_EN = "I can't go that low on the price. Come in and our team will go over the numbers with you in person.";
const COUNTEROFFER_ES = "No puedo bajar a ese precio. Venga y nuestro equipo revisa los números con usted en persona.";
const COUNTEROFFER_ALT_EN = "That price is still lower than I can offer. Our team will go over the numbers with you in person.";
const COUNTEROFFER_ALT_ES = "Ese precio sigue siendo más bajo de lo que puedo ofrecer. Nuestro equipo revisa los números con usted en persona.";
const DOLLAR_NUDGE_EN = "Ha, I like your style! I can't change the price on the phone, but our team will work the best numbers with you in person.";
const DOLLAR_NUDGE_ES = "¡Ja, me gusta su estilo! No puedo cambiar el precio por teléfono, pero nuestro equipo le trabaja los mejores números en persona.";
const DOLLAR_NUDGE_ALT_EN = "Ha, still just a dollar. I can't change the price on the phone, but our team will go over the numbers with you in person.";
const DOLLAR_NUDGE_ALT_ES = "¡Ja, sigue siendo un dólar! No puedo cambiar el precio por teléfono, pero nuestro equipo revisa los números con usted en persona.";
const DOLLAR_NUDGE_AGAIN_EN = "Ha, I still can't change the price on the phone. Our team will work the best numbers with you in person.";
const DOLLAR_NUDGE_AGAIN_ES = "¡Ja, todavía no puedo cambiar el precio por teléfono! Nuestro equipo le trabaja los mejores números en persona.";
const DOLLAR_NUDGE_RE =
  /(?:\$\s*1(?![\d,.])|(?:^|[^\d$])1\s*dollars?|\b(?:one|a)\s+dollars?|\bun\s+dolar)\b(?:\s+\w+){0,4}\s*(?:less|off|menos)\b|\b(?:less|off|menos)\b(?:\s+\w+){0,3}\s*(?:\$\s*1(?![\d,.])|(?:one|a|1)\s+dollars?|un\s+dolar)\b/i;

function isDollarNudge(text) {
  const src = String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (/\$\s*1\s*,\s*\d|\b(?:ten|hundred|thousand|cien|mil)\b/.test(src)) return false;
  return DOLLAR_NUDGE_RE.test(src);
}
const REPEAT_LINE = "Sorry, I didn't quite catch that — how can I help you today?";
const SILENCE_GOODBYE_LINE =
  "It looks like we got disconnected. Feel free to call us back anytime. Goodbye.";
const CONSENT_LINE = "If we miss you, can I text you?";
const BOOK_AFTER_MISS_LINE =
  "Nobody picked up. I can book a visit for you now. What day and time works?";
const BOOK_AFTER_MISS_SMS_LINE =
  "Nobody picked up, so I texted you. I can book a visit for you now. What day and time works?";
const BOOK_AFTER_HOURS_LINE =
  "We're closed right now. Our team will call you back when we open. Anything else I can help with?";
const DEAD_END_CONNECT_RE =
  /cannot connect|can't connect|can not connect|could(?: not|'t) connect|unable to connect|leave (?:a |your )?message|after the tone|no one is available|nobody(?:'s| is)? available|tied up on another line/i;

const HANGUP_RE =
  /^\s*(bye|goodbye|good bye|hang up|that's all|thats all|no thanks|stop)\s*[.!]?\s*$/i;
const TRANSFER_RE =
  /\b((talk|speak|connect|transfer)( me)?( to| with)? (a |the )?(salesperson|sales person|sales rep|sales|someone|a person|person|human|manager|closer|bdc|rep|agent)|transfer( me)?|live (person|agent|rep)|real person|human please|(get|give) me (a |the )?(salesperson|sales person|manager|person|human)|want (a |the )?(salesperson|sales person|person|human|manager))\b/i;

function actionSayListen(say, { language = "en", acceptDigits = false } = {}) {
  return {
    action: "say_listen",
    say: String(say || "").trim(),
    listen: true,
    language: language === "es" ? "es" : "en",
    acceptDigits: Boolean(acceptDigits),
  };
}

function actionTransfer(say, transferTo, dialPhones, timeoutSeconds = 15, whisper = "") {
  return {
    action: "transfer",
    say: String(say || TRANSFER_LINE).trim(),
    listen: false,
    transferTo: transferTo === "bdc" ? "bdc" : "senior_closer",
    dialPhones: Array.isArray(dialPhones) ? dialPhones : [],
    timeoutSeconds: Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 15,
    whisper: String(whisper || "").trim(),
  };
}

function actionHangup(say, { language = "en" } = {}) {
  return {
    action: "hangup",
    say: String(say || HANGUP_LINE).trim(),
    listen: false,
    language: language === "es" ? "es" : "en",
  };
}

function actionStaffRing(phones, timeoutSeconds) {
  return {
    action: "staff_ring",
    say: "",
    listen: false,
    dialPhones: Array.isArray(phones) ? phones.filter(Boolean) : [],
    timeoutSeconds: clampRingSeconds(timeoutSeconds),
  };
}

function staffRingPhones(dealer) {
  const stored = phoneList(dealer?.voice_staff_ring_phones);
  const phones = stored.length ? stored : salesLinePhones(dealer);
  const manager = normalizePhone(dealer?.sms_manager_mobile);
  const withoutManager = phones.filter((phone) => phone && phone !== manager);
  if (withoutManager.length) return withoutManager;
  return phones.filter(Boolean);
}

function greetingFor(_dealerName, _context = {}, lang = "en") {
  if (lang === "es") return `${FL_GREETING_ES} ${LANG_PROMPT_FOR_SPANISH_CALL}`;
  return `${FL_GREETING_EN} ${LANG_PROMPT_FOR_ENGLISH_CALL}`;
}

// Spoken-number and price-lead-in words that must never end a cut-off line ("cuarenta y dos mil" ≠ $42,500).
const NUMBER_TAIL_RE =
  /^(?:\$?[\d,.]+k?|and|y|e|of|de|del|at|por|en|is|es|un|una|cuesta|dollars?|d[oó]lares|thousand|hundred|mil|mill[oó]n|millones|cien(?:to)?s?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci\p{L}*|veinti?\p{L}*|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|doscient\p{L}*|trescient\p{L}*|cuatrocient\p{L}*|quinient\p{L}*|seiscient\p{L}*|setecient\p{L}*|ochocient\p{L}*|novecient\p{L}*)$/iu;

function wordsOf(text) {
  return String(text || "").split(/\s+/).filter(Boolean);
}

function speakForPhone(text, { maxSentences = 2, maxWords = 38, maxChars = 280 } = {}) {
  const clean = sanitizeVoiceOutput(text);
  let sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (maxSentences > 0) sentences = sentences.slice(0, maxSentences);
  const fits = (s) =>
    (!(maxWords > 0) || wordsOf(s).length <= maxWords) && (!(maxChars > 0) || s.length <= maxChars);

  // Keep whole sentences only: never cut a sentence (or a price) in half when there's a shorter option.
  let next = "";
  for (const sentence of sentences) {
    const candidate = next ? `${next} ${sentence}` : sentence;
    if (!fits(candidate)) break;
    next = candidate;
  }
  if (next) return next.trim();

  // The first sentence alone is too long: cut words, then drop any dangling number / price lead-in.
  let words = wordsOf(sentences[0] || clean);
  if (maxWords > 0) words = words.slice(0, maxWords);
  while (maxChars > 0 && words.length && words.join(" ").length > maxChars - 1) words.pop();
  while (words.length > 1 && NUMBER_TAIL_RE.test(words[words.length - 1].replace(/[,;:.!?¿¡\-]+$/u, ""))) {
    words.pop();
  }
  return `${words.join(" ").replace(/[,;:\-]+$/, "")}.`;
}

function buyerAskedPrices(text) {
  const src = String(text || "");
  const mileage = new Set();
  src.replace(/\b(\d{1,3}(?:,\d{3})+|\d{3,6})\s*(miles|mi)\b/gi, (_, raw) => {
    const amount = Number(String(raw).replace(/,/g, ""));
    if (Number.isFinite(amount)) mileage.add(amount);
    return _;
  });
  const amounts = [];
  const pushAmount = (amount) => {
    if (!Number.isFinite(amount) || amount < 1000) return;
    if (amount >= 1980 && amount <= 2035) return;
    if (mileage.has(amount)) return;
    amounts.push(amount);
  };
  extractQuotedPrices(src).forEach((item) => pushAmount(item.amount));
  const written = src.match(/\b\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\b/g) || [];
  written.forEach((raw) => pushAmount(Number(String(raw).replace(/,/g, ""))));
  const bare = src.match(/\b\d{4,6}\b/g) || [];
  bare.forEach((raw) => pushAmount(Number(raw)));
  return amounts;
}

function asksAboutCar(text) {
  return /(?:^|[^\p{L}])(have|available|got|price|cost|how much|looking for|interested in|car|vehicle|suv|truck|accord|camry|civic|corolla|rav4|f-?150|silverado|mustang|precio|carro|carros|troca|trocas|guagua|guaguas|camioneta|busco|tienen|millaje)(?=$|[^\p{L}])/iu.test(
    String(text || "")
  );
}

function inventorySpokenAnswer(top, language = "en") {
  if (language === "es") return inventorySpokenAnswerEs(top);
  if (!top) return "";
  const label =
    String(top.vehicle || "").trim() ||
    [top.year, top.make, top.model, top.trim].filter(Boolean).join(" ");
  if (!label) return "";
  const trim = String(top.trim || "").trim();
  let line = `Yes, we've got a ${label}`;
  if (trim && !new RegExp(`\\b${trim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(line)) {
    line += ` ${trim}`;
  }
  if (top.color) line += ` in ${top.color}`;
  if (top.mileage != null && top.mileage !== "") {
    line += ` with ${Number(top.mileage).toLocaleString("en-US")} miles`;
  }
  if (Number(top.askingPrice) > 0) {
    line += ` at $${Math.round(Number(top.askingPrice)).toLocaleString("en-US")} plus tax and dealer fees`;
  }
  return `${line}.`;
}

async function rememberVehicle(leadId, top) {
  if (!leadId || !top) return;
  const label =
    String(top.vehicle || "").trim() ||
    [top.year, top.make, top.model, top.trim].filter(Boolean).join(" ");
  if (!label) return;
  try {
    await Lead.updateSalesFacts(leadId, { vehicle: label });
  } catch (err) {
    console.error("[VOICE] vehicle save failed:", err.message);
  }
}

async function matchedVehicle(dealershipId, leadId, text) {
  const lead = leadId ? await Lead.findById(leadId) : null;
  const inventory = await matchInventory(dealershipId, text, {
    limit: 3,
    leadId,
    knownVehicle: String(lead?.vehicle || "").trim(),
  });
  return {
    lead,
    source: inventory.source,
    matched: Boolean(inventory.matchedByToken),
    top: inventory.matchedByToken ? inventory.matches?.[0] || null : null,
    matches: inventory.matches || [],
    category: inventory.category || null,
    categoryMissing: Boolean(inventory.categoryMissing),
  };
}

async function belowFloorPush(dealershipId, leadId, text) {
  const asked = buyerAskedPrices(text);
  if (!asked.length) return false;
  const found = await matchedVehicle(dealershipId, leadId, text);
  if (!found.top) return false;
  const floor = effectiveQuoteFloor({
    oemMapPrice: found.top.oemMapPrice,
    minPrice: found.top.minPrice,
    floorPrice: found.top.minPrice,
  });
  const asking = Number(found.top.askingPrice) || 0;
  const regular = String(found.lead?.buyerTier || "REGULAR").toUpperCase() !== "ADVOCATE";
  const limit = regular && asking > 0 ? asking : floor;
  if (limit == null) return false;
  return asked.some((amount) => amount < limit);
}

const IDENTITY_QUESTION_RE =
  /(phone number|my number|number (?:do you|you) have|how do you know|caller id|on file|n[uú]mero de tel[eé]fono|mi n[uú]mero|tiene mi n[uú]mero|c[oó]mo sabe)/i;
const PRICE_OR_MILES_ASK_RE =
  /(price|cost|how much|miles|mileage|otd|out[\s-]?the[\s-]?door|payment|precio|cu[aá]nto|millas|millaje|mensualidad|letra)/i;
const PRICE_OR_MILES_SENTENCE_RE = /(\$\s?\d|\d[\d,]*\s*(?:miles|millas)|d[oó]lares|dollars|\bmiles\b|\bmillas\b|\bthousand\b|\bmil\b)/i;

/** Caller asked about their phone number / identity (not price): drop any price or mileage sentence. */
function stripUnaskedCarFacts(text, reply, lead = null, language = "en") {
  if (!IDENTITY_QUESTION_RE.test(String(text || "")) || PRICE_OR_MILES_ASK_RE.test(String(text || ""))) {
    return reply;
  }
  const sentences = String(reply || "").split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept = sentences.filter((s) => !PRICE_OR_MILES_SENTENCE_RE.test(s));
  if (kept.length === sentences.length) return reply;
  if (kept.some((s) => !/\?$/.test(s))) return kept.join(" ");
  const last4 = String(lead?.customerPhone || "").replace(/\D/g, "").slice(-4);
  const es = language === "es";
  const answer = last4.length === 4
    ? es ? `Sí, veo su número que termina en ${last4} en el identificador de llamadas.` : `Yes, I see your number ending in ${last4} on caller ID.`
    : es ? "No tengo su número todavía." : "I don't have your number yet.";
  return [answer, ...kept].join(" ");
}

/**
 * Same price rules as SMS: compliance guard (floor clamp, pinned car, trade-in, facts) on digit prices,
 * then the asking price is the minimum unless the floor is unlocked (ADVOCATE who asked for the best/OTD price).
 * Spanish words for prices and miles are produced only after every check.
 */
const SPEC_ANSWERED_RE = /(confirm|team (?:will|can)|nuestro equipo|equipo (?:le |se lo |se las )?confirma)/i;

const CONDITION_CLAIM_RE =
  /\b(?:in (?:great|good|excellent|perfect) condition|known for (?:its |their )?(?:reliability|performance|quality)|impressive performance|very reliable|well[- ]maintained|en (?:excelente|buen) estado|conocid[oa] por su (?:confiabilidad|fiabilidad))\b/i;

function stripConditionClaims(reply, lang = "en") {
  const text = String(reply || "").trim();
  if (!text || !CONDITION_CLAIM_RE.test(text)) return text;
  const kept = text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => {
      if (!CONDITION_CLAIM_RE.test(sentence)) return sentence;
      const miles = sentence.match(/\b(\d{1,3}(?:,\d{3})+|\d{3,6})\s*(miles|millas)\b/i);
      const confirm = lang === "es" ? "Nuestro equipo confirma la condición." : "Our team will confirm the condition.";
      if (miles) {
        return lang === "es"
          ? `Tiene ${miles[1]} millas. ${confirm}`
          : `It has ${miles[1]} miles. ${confirm}`;
      }
      return confirm;
    })
    .filter(Boolean);
  return kept.join(" ").replace(/\s+/g, " ").trim();
}

function foldAsk(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

/** The caller is saying they will visit, not asking what inventory is coming in. */
function callerComingSoon(text) {
  const src = foldAsk(text);
  if (/\b(?:expect|upcoming|arriv\w*|inventory|new arrivals?|get any|have any|do you)\b/.test(src)) return false;
  return /\b(?:i(?:'ll| will| am going to|'m going to)|we(?:'ll| will)|i'll)\b[\s\S]{0,48}\b(?:come|coming) in\b/.test(src) ||
    /\b(?:i'll|i will) come in soon\b/.test(src);
}

function futureInventoryAsk(text) {
  const src = foldAsk(text);
  if (callerComingSoon(text)) return false;
  if (/\b(?:i(?:'ll| will)|i'm|i am|we(?:'ll| will))\b[\s\S]{0,40}\b(?:come|coming) in\b/.test(src)) return false;
  if (/\b(?:appointment|visit|test drive|appraisal|how long)\b/.test(src) &&
    !/\b(?:inventory|arriv\w*|coming in|coming soon|upcoming|new arrivals?)\b/.test(src)) {
    return false;
  }
  const incoming = /\b(?:upcoming inventory|new arrivals?|incoming|coming soon|coming in soon|come in soon|coming in|available soon|arriv\w* soon|near future|in the future)\b/.test(src);
  const expectStock = /\bexpect(?:s|ed|ing)?\b[\s\S]{0,56}\b(?:have|get|see|receive|stock|arriv\w*|inventory|cars?|vehicles?|models?|lamborghini|bmw|one|any)\b/.test(src);
  const soonStock = /\b(?:get|have)\b[\s\S]{0,40}\bsoon\b/.test(src) &&
    /\b(?:cars?|vehicles?|models?|inventory|stock|lamborghini|bmw|any|one)\b/.test(src);
  return incoming || expectStock || soonStock;
}

function asksAppointmentDuration(text) {
  const src = foldAsk(text);
  return /\b(?:how long|how much time|how many (?:minutes|hours))\b/.test(src) &&
    /\b(?:appointment|visit|test drive)\b/.test(src) &&
    !/\b(?:apprais\w*|trade[\s-]?in)\b/.test(src);
}

function asksStoreAddress(text) {
  const src = foldAsk(text);
  return /\b(?:your address|the address|store address|what(?:'s| is) your address|where are you|your location|directions|su direccion|donde (?:estan|quedan)|ubicacion)\b/.test(src) &&
    !/\b(?:e-?mail|my address|mi direccion)\b/.test(src);
}

function asksToLeaveNumber(text) {
  return /\b(?:take (?:down )?my (?:number|information|info|contact)|take my number down|leave my (?:number|contact|information)|give you my (?:number|information)|set me up for (?:that |the )?text|text me (?:if|when|about)|send me a text|call me when|keep me (?:updated|in the loop|posted)|be updated|notify me|tomar mi n[uú]mero)\b/i.test(String(text || ""));
}

function promisesInventoryText(reply) {
  return /\b(?:text you (?:if|when) (?:one|something|a car|one of those) comes in|text you if we get|text you when we get|team texts? you|have our team text you|escribir si entra|le puede escribir si)\b/i.test(String(reply || ""));
}

function noteField(note, label) {
  const match = String(note || "").match(new RegExp(`${label}:\\s*([^.]+)`, "i"));
  return String(match?.[1] || "").trim();
}

function keepKnownFact(next, previous) {
  const value = String(next || "").trim();
  if (value && !/^not stated$/i.test(value)) return value;
  const prior = String(previous || "").trim();
  if (prior && !/^not stated$/i.test(prior)) return prior;
  return "not stated";
}

function inventoryWantedVehicle(text) {
  const hits = [...String(text || "").matchAll(/\b((?:19|20)\d{2}\s+)?(?:lamborghinis?(?:\s+[a-z0-9-]+)?|bmws?(?:\s+[a-z0-9-]+)?|ford\s+f-?150s?|silverados?|civics?|camrys?|urus|m4s?)\b/gi)]
    .map((match) => match[0].replace(/\s+/g, " ").trim());
  if (!hits.length) return "";
  hits.sort((a, b) => b.length - a.length);
  return hits[0].replace(/lamborghinis\b/i, "Lamborghini").replace(/bmws\b/i, "BMW");
}

function inventoryBodyStyle(text) {
  const found = [];
  const seen = new Set();
  const re = /\b(luxury\s+suvs?|sports?\s+cars?|performance\s+cars?|sporty\s+coupes?|suvs?|coupes?|sedans?|trucks?|pickups?|convertibles?)\b/gi;
  for (const match of String(text || "").matchAll(re)) {
    const label = match[0]
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/suvs\b/, "suv")
      .replace(/cars\b/, "car")
      .replace(/coupes\b/, "coupe")
      .replace(/sedans\b/, "sedan")
      .replace(/trucks\b/, "truck")
      .replace(/pickups\b/, "pickup")
      .replace(/convertibles\b/, "convertible");
    if (seen.has(label)) continue;
    seen.add(label);
    found.push(label);
  }
  return found.join(", ");
}

async function inventoryAlertExists(leadId) {
  if (!leadId) return false;
  try {
    const [rows] = await pool.query(
      `SELECT id FROM lead_notes WHERE lead_id = ? AND note LIKE 'Inventory alert:%' LIMIT 1`,
      [leadId]
    );
    return Boolean(rows[0]);
  } catch {
    return false;
  }
}

function callerIdConfirm(call, lang = "en") {
  const digits = String(call?.from_number || "").replace(/\D/g, "");
  const last4 = digits.slice(-4);
  if (lang === "es") {
    return last4
      ? `Usaré el número desde el que llama, que termina en ${last4}.`
      : "Usaré el número desde el que está llamando.";
  }
  return last4
    ? `I'll use the number you're calling from, ending in ${last4}.`
    : "I'll use the number you're calling from.";
}

function refuseNumber(reply) {
  return /\b(?:can't|cannot|can not) take (?:your|my|a) number\b|\bno puedo (?:tomar|guardar) su n[uú]mero\b/i.test(String(reply || ""));
}

async function saveInventoryAlert({ dealer, leadId, call, spoken }) {
  if (!leadId) return;
  const lead = await Lead.findById(leadId).catch(() => null);
  const lines = [...voiceBrowse.callerMemory(call?.id).lines, spoken].filter(Boolean).join(" ");
  let previous = "";
  try {
    const [prior] = await pool.query(
      `SELECT note FROM lead_notes WHERE lead_id = ? AND note LIKE 'Inventory alert:%' ORDER BY created_at DESC LIMIT 1`,
      [leadId]
    );
    previous = String(prior[0]?.note || "");
  } catch {
    previous = "";
  }
  const wanted = keepKnownFact(
    inventoryWantedVehicle(lines) || String(lead?.vehicle || "").trim(),
    noteField(previous, "Wanted vehicle")
  );
  const body = keepKnownFact(inventoryBodyStyle(lines), noteField(previous, "Body style"));
  const budget = keepKnownFact(
    String(lead?.budget || "").trim() ||
      (lines.match(/\$\s?\d[\d,]*(?:\s*(?:to|-|–)\s*\$?\s?\d[\d,]*)?|\b\d{2,3}\s*k\b/i) || [])[0] ||
      "",
    noteField(previous, "Budget")
  );
  const last4 = String(call?.from_number || lead?.customerPhone || "").replace(/\D/g, "").slice(-4) || "unknown";
  const note =
    `Inventory alert: text when one comes in. Wanted vehicle: ${wanted}. Body style: ${body}. Budget: ${budget}. Caller ID ending in ${last4}.`;
  try {
    const [existingMsg] = await pool.query(
      `SELECT id FROM conversation_messages WHERE lead_id = ? AND message LIKE 'Inventory alert:%' ORDER BY created_at DESC LIMIT 1`,
      [leadId]
    );
    if (existingMsg[0]) {
      await pool.query(`UPDATE conversation_messages SET message = ? WHERE id = ?`, [note, existingMsg[0].id]);
    } else {
      await Conversation.createMessage({ leadId, senderType: "AI", message: note, channel: "voice" });
    }
  } catch (err) {
    console.error("[VOICE] inventory alert inbox save failed:", err.message);
  }
  try {
    let [users] = await pool.query(
      `SELECT id FROM users WHERE dealership_id = ? ORDER BY created_at ASC LIMIT 1`,
      [dealer.id]
    );
    if (!users[0]) {
      [users] = await pool.query(`SELECT id FROM users WHERE role = 'Super Admin' ORDER BY created_at ASC LIMIT 1`);
    }
    if (!users[0]) return;
    const [existingNote] = await pool.query(
      `SELECT id FROM lead_notes WHERE lead_id = ? AND note LIKE 'Inventory alert:%' ORDER BY created_at DESC LIMIT 1`,
      [leadId]
    );
    if (existingNote[0]) {
      await pool.query(`UPDATE lead_notes SET note = ? WHERE id = ?`, [note, existingNote[0].id]);
    } else {
      await pool.query(
        `INSERT INTO lead_notes (id, lead_id, user_id, note) VALUES (?, ?, ?, ?)`,
        [`note_${randomUUID().slice(0, 8)}`, leadId, users[0].id, note]
      );
    }
  } catch (err) {
    console.error("[VOICE] inventory alert note failed:", err.message);
  }
}

function futureInventoryReply(lang = "en") {
  return lang === "es"
    ? "No le puedo decir cuándo nos llegará uno, pero nuestro equipo le puede escribir si entra uno. ¿Qué tipo de carro o presupuesto le funciona?"
    : "I can't say when we'll get one, but I can have our team text you if one comes in. What body style or budget are you open to?";
}

function askedToVisitOrBook(text) {
  const blob = String(text || "").toLowerCase();
  if (/\b(?:come|coming) in soon\b|\bbefore\b[\s\S]{0,48}\b(?:come|coming) in\b/.test(blob)) return false;
  if (/\b(?:features?|specs?|price|details)\b/.test(blob) && /\b(?:before|first)\b/.test(blob) && !/\b(?:book|schedule|test drive)\b/.test(blob)) {
    return false;
  }
  return wantsAppointment(text) || asksVisitTime(text) ||
    /\b(?:come see|come look|want to see|like to see|good time|cuando puedo (?:ir|ver|visitar))\b/.test(blob);
}

function bookingOnlyReply(text) {
  const src = String(text || "");
  if (!/\bwhat day and time works\b|\bwhat time works\b|\bone open time is\b|\bqu[eé] d[ií]a y hora\b|\ba qu[eé] hora le funciona\b/i.test(src)) {
    return false;
  }
  return !/\b(confirm|can't say|cannot say|team|miles|lenders|finance|closed|hours|don't have|do not have|\$)\b/i.test(src);
}

function asksWhatCar(text) {
  return /what car are you looking at|qu[eé] carro est[aá] buscando/i.test(String(text || ""));
}

function directQuestion(text) {
  const src = String(text || "");
  return /[?¿]|\b(?:what|how|do|does|can|could|will|would|is|are|tell me|quiero saber|puede)\b/i.test(src);
}

async function discussedCarLabel(dealer, leadId) {
  if (!dealer?.id || !leadId) return "";
  try {
    const pinned = await loadPinnedRow(dealer.id, leadId);
    if (pinned) return [pinned.year, pinned.make, pinned.model].filter(Boolean).join(" ");
  } catch {
    /* pin lookup is best effort */
  }
  try {
    const lead = await Lead.findById(leadId);
    return String(lead?.vehicle || "").trim();
  } catch {
    return "";
  }
}

function answerAboutDiscussedCar(label, lang = "en") {
  if (!label) {
    return lang === "es" ? "Nuestro equipo le confirma eso." : "Our team will confirm that.";
  }
  return lang === "es"
    ? `Seguimos con el ${label}. Nuestro equipo le confirma eso.`
    : `We're still on the ${label}. Our team will confirm that.`;
}

async function hardenSpokenReply(dealer, lead, text, reply, vehicle, language = "en", { floorUnlocked = false } = {}) {
  let digits = spelledPricesToDigits(removePlaceholders(reply, { dealerName: dealer?.name }));
  const specChecked = enforceSpecFacts(digits, vehicle, language);
  digits = specChecked.text;
  if (specChecked.removed && !specKeys(text).length) {
    // The caller never asked for a spec, so name what the team will confirm.
    digits = digits
      .replace(SPEC_CONFIRM_EN, "Our team will confirm its specs with you.")
      .replace(SPEC_CONFIRM_ES, "Nuestro equipo le confirma las especificaciones.");
  }
  if (vehicle && voiceSalesRules.salesTopic(text) === "specs" && !SPEC_ANSWERED_RE.test(digits)) {
    const confirm = specAnswer(text, vehicle, language);
    const question = digits.split(/(?<=[.!?])\s+/).filter((s) => /\?$/.test(s)).pop();
    digits = question ? `${confirm} ${question}` : confirm;
  }
  const guarded = await guardAiReply({
    dealershipId: dealer.id,
    text: digits,
    leadId: lead?.id || null,
    customerText: text,
    vehicleHint: vehicle,
    channel: "voice",
    floorUnlocked,
  });
  let next = guarded.text || digits;
  const asking = Number(vehicle?.askingPrice) || 0;
  if (!floorUnlocked && asking > 0 && !guarded.perCar) {
    next = enforceNeverBelowFloor(next, asking).text;
  }
  next = stripUnaskedCarFacts(text, next, lead, language);
  next = stripConditionClaims(next, language);
  next = removePlaceholders(next, { dealerName: dealer?.name });
  if (language === "es") next = speakMilesInSpanish(speakPricesInSpanish(next));
  return speakForPhone(next, { maxSentences: 2 });
}

function phoneList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((item) => normalizePhone(item)).filter(Boolean))];
  }
  const text = String(raw || "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      return phoneList(JSON.parse(text));
    } catch {
      return [];
    }
  }
  return [...new Set(text.split(/[,\s]+/).map((item) => normalizePhone(item)).filter(Boolean))];
}

async function loadDealer(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, phone, timezone, senior_closer_mobile, sms_manager_mobile,
            voice_answer_mode, voice_hours_json, voice_staff_ring_phones, voice_bdc_phones,
            voice_ring_seconds, voice_transfer_seconds, voice_transfer_target,
            voice_test_mode, voice_test_transfer_phone
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

async function loadCall(callId) {
  const [rows] = await pool.query(`SELECT * FROM voice_calls WHERE id = ? LIMIT 1`, [callId]);
  return rows[0] || null;
}

function transferChoice(dealer, spoken) {
  const wantsBdc = /\bbdc\b/i.test(String(spoken || ""));
  const preferred = String(dealer?.voice_transfer_target || "senior_closer")
    .trim()
    .toLowerCase();
  const closer = normalizePhone(dealer?.senior_closer_mobile);
  const bdc = phoneList(dealer?.voice_bdc_phones);
  const manager = normalizePhone(dealer?.sms_manager_mobile);
  const withoutManager = (phones) => phones.filter((phone) => phone && phone !== manager);

  if ((wantsBdc || preferred === "bdc") && withoutManager(bdc).length) {
    return { transferTo: "bdc", dialPhones: withoutManager(bdc) };
  }
  if (closer) {
    return { transferTo: "senior_closer", dialPhones: [closer] };
  }
  if (withoutManager(bdc).length) {
    return { transferTo: "bdc", dialPhones: withoutManager(bdc) };
  }
  if (bdc.length) {
    return { transferTo: "bdc", dialPhones: bdc };
  }
  if (manager) {
    return { transferTo: "senior_closer", dialPhones: [manager] };
  }
  return { transferTo: "senior_closer", dialPhones: [] };
}

function namedBuyer(lead) {
  const rawName = String(lead?.customerName || "").trim();
  if (!rawName || /^\+?\d[\d\s().-]*$/.test(rawName)) return "";
  return rawName.split(/\s+/)[0];
}

function budgetSpoken(budget) {
  const raw = String(budget || "").trim();
  if (!raw) return "";
  if (/k\b/i.test(raw) || /~\$/.test(raw)) {
    return raw.replace(/^~/, "");
  }
  const amount = Number(String(raw).replace(/[^0-9.]/g, ""));
  if (Number.isFinite(amount) && amount >= 1000) {
    return `$${Math.round(amount / 1000)}k`;
  }
  return raw.startsWith("$") ? raw : `$${raw}`;
}

function whisperLine(lead) {
  const who = namedBuyer(lead);
  const vehicle = String(lead?.vehicle || "").trim() || "a vehicle";
  const budget = budgetSpoken(lead?.budget);
  const tier =
    lead?.isAdvocate || String(lead?.buyerTier || "").toUpperCase() === "ADVOCATE"
      ? "Advocate"
      : "Regular";
  const buyerBit = who ? `Buyer ${who}` : "Buyer";
  const budgetBit = budget ? `, budget ~${budget.replace(/^~/, "")}` : "";
  return `${spanishCallerTag(lead)}${buyerBit}, ${vehicle}${budgetBit}, ${tier}. Connecting now.`;
}

function missedBuyerSms(lead, lang = "en") {
  if (lang === "es") return missedBuyerSmsEs(lead);
  const name = namedBuyer(lead);
  const vehicle = String(lead?.vehicle || "").trim();
  const about = vehicle ? ` about the ${vehicle}` : "";
  const hello = name ? `Sorry we missed you, ${name}!` : "Sorry we missed you!";
  return `${hello} Our team will reach out shortly${about}. Reply STOP to opt out.`;
}

function leadHasSmsConsent(lead) {
  return Boolean(lead?.tcpaConsentStatus && lead?.consentTimestamp);
}

async function saveVoiceConsent(leadId, callId) {
  if (!leadId) return;
  await pool.query(
    `UPDATE leads
     SET tcpa_consent_status = 1,
         consent_timestamp = COALESCE(consent_timestamp, UTC_TIMESTAMP()),
         consent_source = COALESCE(NULLIF(consent_source, ''), 'voice_call'),
         consent_ip_or_signature = COALESCE(NULLIF(consent_ip_or_signature, ''), ?)
     WHERE id = ?`,
    [String(callId || "voice_call").slice(0, 191), leadId]
  );
}

function transferTimeout(dealer) {
  const seconds = Number(dealer?.voice_transfer_seconds);
  return seconds > 0 ? seconds : 15;
}

async function findOrCreateLead(dealershipId, phone) {
  const existing = phone ? await Lead.findByPhone(dealershipId, phone) : null;
  if (existing) return existing;
  return Lead.create({
    customerName: phone || "Voice caller",
    customerPhone: phone || null,
    dealershipId,
    source: "Voice",
    pipeline: "DEALERSHIP",
    status: "NEW",
    score: 50,
    tier: "Tier B",
    notes: "Created from inbound voice call",
  });
}

async function saveTurn(leadId, senderType, text) {
  const message = String(text || "").trim();
  if (!leadId || !message) return null;
  return Conversation.createMessage({
    leadId,
    senderType,
    message,
    channel: "voice",
  });
}

async function markCall(callId, fields) {
  const sets = [];
  const values = [];
  Object.entries(fields).forEach(([key, value]) => {
    sets.push(`${key} = ?`);
    values.push(value);
  });
  if (!sets.length) return;
  values.push(callId);
  await pool.query(`UPDATE voice_calls SET ${sets.join(", ")} WHERE id = ?`, values);
}

async function saveBookingState(callId, booking) {
  if (!callId || !booking) return;
  try {
    await markCall(callId, {
      booking_stage: booking.stage || null,
      booking_memory: booking.memory ? JSON.stringify(booking.memory) : null,
    });
  } catch (err) {
    console.error("[VOICE] booking memory save failed:", err.message);
  }
}

async function saveCallState(call, patch = {}) {
  if (!call?.id) return null;
  const memory = parseBookingMemory(call.booking_memory, call.from_number || "");
  Object.assign(memory, patch);
  const stage = patch.stage !== undefined ? patch.stage : call.booking_stage || null;
  delete memory.stage;
  await saveBookingState(call.id, { stage, memory });
  return memory;
}

async function isTakeoverActive(dealershipId, leadId, phone) {
  const gate = await shouldSkipAiReply({
    dealershipId,
    leadId,
    buyerPhone: phone,
  });
  return Boolean(gate.skip);
}

const VOICE_NEEDS_BRAIN_RE =
  /\b(phone number|my number|how do you know|on file|appointment|calendar|still (?:set|on|good|booked)|features|specs|specifications|financing|monthly|payment|trade[\s-]?in|discount|hours|open|close|directions|address|spanish|español|espanol|towing|fuel economy|mpg|horsepower|engine|safety)\b/i;

async function dropCurrentVehicle(leadId) {
  if (!leadId) return;
  await clearPinnedVehicle(leadId);
  try {
    await Lead.updateSalesFacts(leadId, { vehicle: null });
  } catch (err) {
    console.error("[VOICE] vehicle clear failed:", err.message);
  }
}

async function rememberRow(leadId, row) {
  await pinVehicle(leadId, row);
  await rememberVehicle(leadId, mapVehicle(row));
}

/** Two questions in one turn, or a financing / trade-in / vehicle history question. */
async function salesRulesReply(dealer, leadId, text, lang, stateKey, callId) {
  if (voiceSalesRules.asksComparison(text)) {
    const compared = await voiceSalesRules.comparisonAnswer({ dealer, text, lang });
    if (compared) {
      await dropCurrentVehicle(leadId);
      voiceBrowse.rememberOffered(stateKey, compared.cars);
      return compared.reply;
    }
  }
  const pair = voiceSalesRules.doubleQuestion(text);
  if (!pair && !voiceSalesRules.salesTopic(text) && voiceSalesRules.asksAddress(text) && !asksStoreHours(text)) {
    const where = await voiceSalesRules.addressAnswer({ dealer, lang });
    if (where) return where;
  }
  const topic = voiceSalesRules.salesTopic(text);
  if (!pair && !topic) return "";
  const lead = leadId ? await Lead.findById(leadId) : null;
  if (pair) {
    const both = await voiceSalesRules.doubleQuestionAnswer({
      dealer,
      lead,
      text,
      lang,
      answerOther: (part) => spokenReply(dealer, leadId, part, { callId, nested: true }),
    });
    if (both) {
      if (both.cars.length === 1) await rememberRow(leadId, both.cars[0]);
      else if (both.cars.length > 1) {
        await dropCurrentVehicle(leadId);
        voiceBrowse.rememberOffered(stateKey, both.cars);
      }
      return both.reply;
    }
  }
  if (!topic) return "";
  if (topic === "documents" && /\b(?:anything|something) else\b|\balgo m[aá]s\b/i.test(text) &&
      /registration|registro/i.test(await voiceBrowse.lastAiReply(stateKey, leadId))) {
    return voiceSalesRules.documentsLine(`${text} trade-in`, lang);
  }
  const answer = await voiceSalesRules.salesRuleAnswer({ dealer, lead, text, lang });
  if (!answer) return "";
  if (answer.car) await rememberRow(leadId, answer.car);
  return answer.reply;
}

async function spokenReply(dealer, leadId, text, { callId = "", avoidReply = "", nested = false } = {}) {
  const lang = nested ? await getLeadLanguage(leadId) : await detectAndSaveLeadLanguage(leadId, text);
  const stateKey = callId || leadId;
  if (isDollarNudge(text)) {
    const prev = String(await voiceBrowse.lastAiReply(stateKey, leadId) || "");
    const first = lang === "es" ? DOLLAR_NUDGE_ES : DOLLAR_NUDGE_EN;
    const alt = lang === "es" ? DOLLAR_NUDGE_ALT_ES : DOLLAR_NUDGE_ALT_EN;
    const again = lang === "es" ? DOLLAR_NUDGE_AGAIN_ES : DOLLAR_NUDGE_AGAIN_EN;
    if (/still just a dollar|sigue siendo un d[oó]lar/i.test(prev)) return again;
    if (/like your style|me gusta su estilo|still can't change the price|todavía no puedo cambiar/i.test(prev)) return alt;
    return first;
  }
  let missingFollowUp = false;
  if (!avoidReply && !nested) {
    const sales = await salesRulesReply(dealer, leadId, text, lang, stateKey, callId);
    if (sales) return sales;
  }
  if (callerComingSoon(text)) {
    return lang === "es" ? "¡Perfecto! ¿Cuándo le gustaría venir?" : "Sounds great! When would you like to come in?";
  }
  if (asksAppointmentDuration(text)) {
    return lang === "es"
      ? "Nuestro equipo le confirma cuánto dura la visita cuando venga."
      : "Our team will confirm how long the visit takes when you come in.";
  }
  if (futureInventoryAsk(text)) return futureInventoryReply(lang);
  if (!avoidReply && !asksStoreHours(text)) {
    const browse = await voiceBrowse.browseTurn({ dealer, callId: stateKey, leadId, text, lang });
    missingFollowUp = Boolean(browse?.followUp);
    if (browse?.reply) {
      await dropCurrentVehicle(leadId);
      return browse.reply;
    }
    if (browse?.pick) {
      await pinVehicle(leadId, browse.row);
      await rememberVehicle(leadId, browse.pick);
      if (!VOICE_NEEDS_BRAIN_RE.test(String(text || ""))) {
        const lead = leadId ? await Lead.findById(leadId) : null;
        return hardenSpokenReply(dealer, lead, text, inventorySpokenAnswer(browse.pick, lang), browse.pick, lang);
      }
    }
  }
  const haggling = voiceBrowse.hagglingOnCall(stateKey, text);
  if ((haggling || !voiceBrowse.budgetAsk(text)) && (await belowFloorPush(dealer.id, leadId, text))) {
    return speakForPhone(lang === "es" ? COUNTEROFFER_ES : COUNTEROFFER_EN);
  }
  if (/\b(?:who|whom|which person|specific person|anyone|someone)\b[^?]{0,30}\bask for\b|\bpor qui[eé]n (?:pregunto|debo preguntar|puedo preguntar)\b/i.test(String(text || ""))) {
    return lang === "es" ? "Pregunte por nuestro equipo en la recepción cuando llegue." : "Just ask for our team at the front desk when you arrive.";
  }

  // Store hours come only from the dealer's real hours (closed days included) — never from the model.
  if (asksStoreHours(text) && !/\$|\bprice\b|\bprecio\b/i.test(String(text || ""))) {
    const lead = leadId ? await Lead.findById(leadId) : null;
    const hoursLine = storeHoursAnswer(hoursFromDealer(dealer), dealer.timezone, lang, new Date(), text);
    const car = String(lead?.vehicle || "").trim();
    const follow =
      lang === "es"
        ? car ? ` ¿Quiere venir a ver el ${car}?` : " ¿Quiere agendar una visita?"
        : car ? ` Want to come see the ${car}?` : " Want to set up a visit?";
    return speakForPhone(`${hoursLine}${follow}`, { maxSentences: 2, maxWords: 38 });
  }

  const found = await matchedVehicle(dealer.id, leadId, text);
  if (!avoidReply && (found.source === "category" || found.categoryMissing)) {
    const listed = found.categoryMissing ? { ...found, matches: [] } : found;
    if (listed.matches.length > 1) {
      await dropCurrentVehicle(leadId);
      voiceBrowse.rememberOffered(stateKey, listed.matches.slice(0, 3));
    }
    return speakForPhone(categorySpokenAnswer(listed, lang), { maxSentences: 2 });
  }
  const alreadyDiscussed =
    found.top &&
    found.lead?.vehicle &&
    String(found.lead.vehicle).toLowerCase().includes(String(found.top.model || "").toLowerCase());
  if (
    !avoidReply &&
    asksAboutCar(text) &&
    found.source !== "browse" &&
    !VOICE_NEEDS_BRAIN_RE.test(String(text || "")) &&
    !alreadyDiscussed
  ) {
    if (found.top) {
      await rememberVehicle(leadId, found.top);
      return hardenSpokenReply(
        dealer,
        found.lead,
        text,
        inventorySpokenAnswer(found.top, lang),
        found.top,
        lang
      );
    }
  }

  let existingAppointment = null;
  try {
    existingAppointment = await getLeadAppointmentSummary(leadId);
  } catch {
    existingAppointment = null;
  }

  const decision = await processConversationalTurn({
    dealershipId: dealer.id,
    dealershipName: dealer.name,
    leadId,
    lastUserMessage: text,
    persistBuyerPath: true,
    maxReplyLen: lang === "es" ? 280 : 220,
    channel: "voice",
    callerContext: {
      callerPhone: found.lead?.customerPhone || "",
      callerName: voiceBrowse.callerMemory(stateKey).name,
      existingAppointment,
      activeVehicle: found.top || found.lead?.vehicle || "",
      timezone: dealer.timezone || "America/New_York",
      storeHours: describeHours(hoursFromDealer(dealer), lang),
      lotSummary: await voiceBrowse.lotSummaryFor(dealer.id).catch(() => null),
      avoidReply,
    },
  });
  const reply =
    String(decision?.generatedResponse || "").trim() ||
    (lang === "es"
      ? "Con gusto le ayudo. ¿Qué carro está buscando?"
      : "I can help with that. What car are you looking at?");
  const top = decision?.matchedByToken ? decision.inventoryMatches?.[0] || found.top : found.top;
  if (top) await rememberVehicle(leadId, top);
  let hardened = await hardenSpokenReply(dealer, found.lead, text, reply, top, lang, {
    floorUnlocked: Boolean(decision?.floorUnlocked),
  });
  const bringsTrade = /\b(bring|bringing|have|got|my)\b[^.?!]{0,20}\btrade[\s-]?in\b/i.test(String(text || "")) &&
    !/\b(no|don['’]?t|do not|without|not)\b[^.?!]{0,15}\btrade/i.test(String(text || ""));
  if (lang !== "es" && bringsTrade && !/trade|apprais/i.test(hardened)) {
    const first = hardened.split(/(?<=[.!?])\s+/)[0];
    hardened = speakForPhone(`${first} Bring your trade-in along and our team will appraise it in person.`);
    if (!/trade/i.test(hardened)) hardened = "Sounds good. Bring your trade-in along and our team will appraise it in person.";
  }
  if (haggling && buyerAskedPrices(text).length &&
      ((hardened.match(/\b(?:19|20)\d{2}\b/g) || []).length > 1 || /\b(in that budget|within your budget|en ese presupuesto)\b/i.test(hardened))) {
    return lang === "es"
      ? "Venga y nuestro equipo revisa los números con usted en persona."
      : "Come in and our team will go over the numbers with you in person.";
  }
  if (!top && (!missingFollowUp || voiceBrowse.outOfStockReply(hardened)) && !avoidReply) {
    const filled = await voiceBrowse.fillVagueOptions({
      dealer, callId: stateKey, leadId, text, reply: hardened, lang,
    });
    if (filled) {
      await dropCurrentVehicle(leadId);
      return filled;
    }
    if (!/\b(?:19|20)\d{2}\b/.test(hardened)) hardened = voiceBrowse.dropVagueOptions(hardened, lang);
  }
  return hardened;
}

function rowLabel(row) {
  return String(row?.vehicle || "").trim() || [row?.year, row?.make, row?.model, row?.trim].filter(Boolean).join(" ");
}

/** "What trucks do you have?" → the real trucks on the lot (or an honest "none" plus what we do have). */
function categorySpokenAnswer(found, lang = "en") {
  const es = lang === "es";
  const rows = found.categoryMissing ? [] : (found.matches || []).slice(0, 3);
  const info = rows.length ? categoryInfoFor(rows) : found.category;
  const word = info?.[es ? "es" : "en"] || (es ? "vehículos" : "vehicles");
  if (!rows.length) {
    return es
      ? `Ahora mismo no tenemos ${word} en el lote. ¿Le interesa otro tipo de vehículo?`
      : `We don't have any ${word} on the lot right now. Would another type of vehicle work for you?`;
  }
  const labels = rows.map(rowLabel).filter(Boolean);
  const list =
    labels.length > 1
      ? `${labels.slice(0, -1).join(", ")} ${es ? "y" : "and"} ${labels[labels.length - 1]}`
      : labels[0];
  if (es) {
    return labels.length > 1
      ? `Sí, tenemos ${info?.esThese || "estos"} ${word}: ${list}. ¿Cuál le interesa?`
      : `Sí, tenemos ${list}. ¿Quiere saber más?`;
  }
  return labels.length > 1
    ? `Yes, we have these ${word}: the ${list}. Which one would you like to hear about?`
    : `Yes, we have the ${list}. Want to hear more about it?`;
}

async function greetAi(call, dealer) {
  const lang = await getLeadLanguage(call.lead_id);
  const greeting = speakForPhone(greetingFor(dealer.name, {}, lang), {
    maxSentences: 0,
    maxWords: GREETING_MAX_WORDS,
    maxChars: 0,
  });
  await markCall(call.id, { status: "ai_active" });
  await saveTurn(call.lead_id, "AI", greeting);
  return {
    callId: call.id,
    leadId: call.lead_id,
    dealershipId: dealer.id,
    ...actionSayListen(greeting, { language: lang, acceptDigits: true }),
  };
}

async function startCall({ callId, dealershipId, from, to, carrier, now } = {}) {
  const id = String(callId || `vcall_${randomUUID().slice(0, 12)}`).slice(0, 128);
  const dealer = await loadDealer(dealershipId);
  if (!dealer) {
    return { callId: id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }

  const fromNumber = normalizePhone(from) || String(from || "").trim();
  const toNumber = normalizePhone(to) || String(to || "").trim();
  const lead = await findOrCreateLead(dealer.id, fromNumber);

  await pool.query(
    `INSERT INTO voice_calls
      (id, dealership_id, lead_id, from_number, to_number, carrier, status, started_at)
     VALUES (?, ?, ?, ?, ?, ?, 'ai_active', UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE
       dealership_id = VALUES(dealership_id),
       lead_id = VALUES(lead_id),
       from_number = VALUES(from_number),
       to_number = VALUES(to_number),
       carrier = VALUES(carrier),
       status = 'ai_active',
       started_at = COALESCE(started_at, UTC_TIMESTAMP())`,
    [id, dealer.id, lead.id, fromNumber || null, toNumber || null, String(carrier || "").trim() || null]
  );

  const {
    getCachedVoiceGoldenExamples,
    getCachedCarrierSpeechHints,
  } = require("./brain/voice31DayLearner");
  // Load approved golden examples + carrier speech hints once at call start (zero DB queries mid-call).
  await Promise.all([
    getCachedVoiceGoldenExamples(dealer.id).catch(() => ""),
    getCachedCarrierSpeechHints(dealer.id).catch(() => ""),
    voiceBrowse.warmLotSummary(dealer.id).catch(() => null),
  ]);

  const when = now instanceof Date ? now : new Date();
  const ringPhones = staffRingPhones(dealer);
  // Test mode: AI answers. Live staff / closer numbers are stored but not rung.
  if (!dealer.voice_test_mode && shouldStaffRingFirst(dealer, when) && ringPhones.length) {
    await markCall(id, { status: "staff_ring" });
    return {
      callId: id,
      leadId: lead.id,
      dealershipId: dealer.id,
      ...actionStaffRing(ringPhones, dealer.voice_ring_seconds),
    };
  }

  if (await isAiPaused()) {
    const paused =
      (await getLeadLanguage(lead.id)) === "es" ? SYSTEM_ES.paused : PAUSED_LINE;
    return beginTransfer(
      { id, lead_id: lead.id, dealership_id: dealer.id, from_number: fromNumber },
      dealer,
      paused,
      "",
      now
    );
  }

  // Human takeover mutes SMS only. On Voice: during business hours, try ringing
  // the closer first; if no answer or after hours, the AI answers normally.
  if (await isTakeoverActive(dealer.id, lead.id, fromNumber)) {
    const closer = normalizePhone(dealer.senior_closer_mobile);
    if (closer && !dealer.voice_test_mode && isWithinBusinessHours(dealer, now)) {
      await markCall(id, { status: "ringing_staff" });
      return {
        callId: id,
        leadId: lead.id,
        dealershipId: dealer.id,
        ...actionStaffRing([closer], transferTimeout(dealer)),
      };
    }
    return greetAi({ id, lead_id: lead.id }, dealer);
  }

  return greetAi({ id, lead_id: lead.id }, dealer);
}

async function handleStaffResult(callId, dialStatus) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  const dealer = await loadDealer(call.dealership_id);
  if (!dealer) {
    return { callId, leadId: call.lead_id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }

  const status = String(dialStatus || "").trim().toLowerCase();
  if (status === "completed" || status === "answered") {
    await pool.query(
      `UPDATE voice_calls
       SET status = 'completed',
           ended_at = COALESCE(ended_at, UTC_TIMESTAMP())
       WHERE id = ?`,
      [callId]
    );
    await finalizeVoiceCall(callId, { status: "completed" });
    return { callId, leadId: call.lead_id, dealershipId: dealer.id, ...actionHangup("") };
  }

  if (await isAiPaused()) {
    await markCall(callId, { missed: 1 });
    return beginTransfer(call, dealer, PAUSED_LINE);
  }

  return greetAi(call, dealer);
}

function knownCallerInfo(call, lead) {
  const mem = parseBookingMemory(call?.booking_memory, call?.from_number || "");
  const name = isRealName(mem.name)
    ? mem.name
    : isRealName(lead?.customerName)
      ? lead.customerName
      : "";
  const phone = mem.phone || call?.from_number || lead?.customerPhone || "";
  const first = name ? name.split(/\s+/)[0] : "";
  return { name, first, phone, bothKnown: Boolean(name && phone) };
}

const CALLBACK_ASK_RE =
  /\b(call[\s-]?back|call me back|get in touch|reach me|contact me|hear (?:back )?from|someone (?:can |will )?call|when (?:can|will|would) (?:someone|somebody|they|a salesperson|the salesperson)|me (?:llaman|llamar[aá]n?|llame|devuelv\w*)|devolver la llamada|comunicar(?:se)? conmigo|contactar(?:me)?)\b/i;

function callbackWhen(open, lang) {
  if (lang === "es") return String(open.phraseEs || open.phrase).replace(/\s*\(([^)]+)\)/, ", $1,");
  return String(open.phrase).replace(/^first thing\s+/, "").replace(/\s*\(([^)]+)\)/, ", $1,");
}

function bookAfterMissLine({ lang = "en", smsSent = false, afterHours = false, open = null } = {}) {
  if (afterHours && open) {
    const when = callbackWhen(open, lang);
    return lang === "es"
      ? `En este momento estamos cerrados y nuestro equipo le llamará ${when}. ¿Le ayudo con algo más?`
      : `We're closed right now, and our team will call you back ${when}. Anything else I can help with?`;
  }
  if (lang === "es") {
    if (afterHours) return SYSTEM_ES.bookAfterHours;
    return smsSent ? SYSTEM_ES.bookAfterMissSms : SYSTEM_ES.bookAfterMiss;
  }
  if (afterHours) return BOOK_AFTER_HOURS_LINE;
  return smsSent ? BOOK_AFTER_MISS_SMS_LINE : BOOK_AFTER_MISS_LINE;
}

async function sendMissedBuyerSmsIfAllowed(call, dealer, lead, lang, now) {
  if (!leadHasSmsConsent(lead)) return { sent: false, reason: "NO_CONSENT" };
  return sendBuyerMissedSms({
    dealershipId: dealer.id || call.dealership_id,
    leadId: call.lead_id,
    phone: call.from_number || lead?.customerPhone,
    body: missedBuyerSms(lead, lang),
    now,
  });
}

/** Missed / after-hours / no-phone transfer: text the buyer if allowed, then stay on the line to book. */
async function resumeAiToBook(call, dealer, { smsSent = false, afterHours = false, open = null } = {}) {
  const lang = await getLeadLanguage(call.lead_id);
  const memory = parseBookingMemory(call.booking_memory, call.from_number || "");
  memory.asked = { ...(memory.asked || {}), slot: true };
  memory.awaiting = "slot";
  memory.outcome = afterHours ? "after_hours_book" : "transfer_missed_book";
  await saveBookingState(call.id, { stage: "collecting", memory });
  await markCall(call.id, { status: "ai_active", missed: 1 });
  const line = bookAfterMissLine({ lang, smsSent, afterHours, open });
  await saveTurn(call.lead_id, "AI", line);
  return {
    callId: call.id,
    leadId: call.lead_id,
    dealershipId: call.dealership_id,
    smsSent: Boolean(smsSent),
    ...actionSayListen(line, { language: lang }),
  };
}

async function doTransfer(call, dealer, spoken = "", say = TRANSFER_LINE) {
  const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
  if (dealer?.voice_test_mode) {
    const testPhone = normalizePhone(dealer.voice_test_transfer_phone);
    if (!testPhone) {
      await saveCallState(call, { outcome: "test_mode_no_transfer" });
      const lang = await getLeadLanguage(call.lead_id);
      const sms = await sendMissedBuyerSmsIfAllowed(call, dealer, lead, lang, new Date());
      return resumeAiToBook(call, dealer, { smsSent: sms.sent });
    }
    const whisper = whisperLine(lead);
    const result = actionTransfer(say, "test_number", [testPhone], transferTimeout(dealer), whisper);
    await saveTurn(call.lead_id, "AI", result.say);
    await markCall(call.id, { status: "transferred", transferred_to: "test_number" });
    return { callId: call.id, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
  }
  const choice = transferChoice(dealer, spoken);
  if (!choice.dialPhones.length) {
    const info = knownCallerInfo(call, lead);
    await saveCallState(call, { outcome: "transfer_missed" });
    const closerPhone = normalizePhone(dealer?.senior_closer_mobile);
    if (closerPhone) {
      await sendCloserCallbackSms({
        dealershipId: dealer.id,
        closerPhone,
        body: `${spanishCallerTag(lead)}Missed transfer callback: ${info.name || "Caller"} (${info.phone || "no number"}).`,
      });
    }
    const lang = await getLeadLanguage(call.lead_id);
    const sms = await sendMissedBuyerSmsIfAllowed(call, dealer, lead, lang, new Date());
    return resumeAiToBook(call, dealer, { smsSent: sms.sent });
  }
  const whisper = whisperLine(lead);
  const result = actionTransfer(say, choice.transferTo, choice.dialPhones, transferTimeout(dealer), whisper);
  await saveTurn(call.lead_id, "AI", result.say);
  await markCall(call.id, { status: "transferred", transferred_to: choice.transferTo });
  return { callId: call.id, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
}

async function askTransferConsent(call) {
  const lang = await getLeadLanguage(call.lead_id);
  const result = actionSayListen(lang === "es" ? SYSTEM_ES.consent : CONSENT_LINE, {
    language: lang,
  });
  await saveTurn(call.lead_id, "AI", result.say);
  await markCall(call.id, { status: "sms_consent" });
  return { callId: call.id, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
}

async function beginTransfer(call, dealer, say = TRANSFER_LINE, spoken = "", now = new Date()) {
  if (!dealer) {
    return { callId: call.id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }
  if (!isWithinBusinessHours(dealer, now)) {
    const open = nextOpeningInfo(dealer, now);
    const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
    const info = knownCallerInfo(call, lead);
    const callerName = info.name || "Caller";
    const callerPhone = info.phone;
    const lang = await getLeadLanguage(call.lead_id);
    await saveCallState(call, {
      outcome: `after_hours_callback:${open.shortLabel}`,
    });
    const closerPhone = normalizePhone(dealer.senior_closer_mobile);
    if (closerPhone) {
      const tag = spanishCallerTag(lead);
      await sendCloserCallbackSms({
        dealershipId: dealer.id,
        closerPhone,
        body: `${tag}After-hours callback (${open.phrase}): ${callerName} (${callerPhone || "no number"}).`,
      });
    }
    const sms = await sendMissedBuyerSmsIfAllowed(call, dealer, lead, lang, now);
    return resumeAiToBook(call, dealer, { smsSent: sms.sent, afterHours: true, open });
  }
  const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
  if (!leadHasSmsConsent(lead)) {
    return askTransferConsent(call);
  }
  return doTransfer(call, dealer, spoken, say);
}

async function transferCall(callId, spoken = "", now = new Date()) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  await saveCallState(call, { transferRequested: true });
  const dealer = await loadDealer(call.dealership_id);
  const lang = await getLeadLanguage(call.lead_id);
  return beginTransfer(
    call,
    dealer,
    lang === "es" ? SYSTEM_ES.transfer : TRANSFER_LINE,
    spoken,
    now
  );
}

async function whisperForCall(callId) {
  const call = await loadCall(callId);
  if (!call?.lead_id) return "Buyer. Connecting now.";
  const lead = await Lead.findById(call.lead_id);
  return whisperLine(lead);
}

async function finishMissedTransfer(call, dealer, now) {
  const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
  const info = knownCallerInfo(call, lead);
  await saveCallState(call, { outcome: "transfer_missed" });
  const closerPhone = normalizePhone(dealer?.senior_closer_mobile);
  const lang = await getLeadLanguage(call.lead_id);
  if (closerPhone) {
    await sendCloserCallbackSms({
      dealershipId: call.dealership_id,
      closerPhone,
      body: `${spanishCallerTag(lead)}Missed transfer callback: ${info.name || "Caller"} (${info.phone || "no number"}).`,
    });
  }
  const sms = await sendMissedBuyerSmsIfAllowed(call, dealer, lead, lang, now);
  return resumeAiToBook(call, dealer, { smsSent: sms.sent });
}

async function handleTransferResult(callId, dialStatus, now) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  const dealer = await loadDealer(call.dealership_id);
  if (!dealer) {
    return { callId, leadId: call.lead_id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }
  const status = String(dialStatus || "").trim().toLowerCase();
  if (status === "completed" || status === "answered") {
    await pool.query(
      `UPDATE voice_calls
       SET status = 'completed',
           ended_at = COALESCE(ended_at, UTC_TIMESTAMP())
       WHERE id = ?`,
      [callId]
    );
    await finalizeVoiceCall(callId, { status: "completed" });
    return { callId, leadId: call.lead_id, dealershipId: dealer.id, ...actionHangup("") };
  }
  return finishMissedTransfer(call, dealer, now);
}

async function handleDialResult(callId, dialStatus, now) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  if (String(call.status || "") === "transferred") {
    return handleTransferResult(callId, dialStatus, now);
  }
  return handleStaffResult(callId, dialStatus);
}

async function hangUp(callId, say = HANGUP_LINE) {
  const call = await loadCall(callId);
  const lang = call?.lead_id ? await getLeadLanguage(call.lead_id) : "en";
  const result = actionHangup(say, { language: lang });
  if (call?.lead_id) await saveTurn(call.lead_id, "AI", result.say);
  if (call) {
    await pool.query(
      `UPDATE voice_calls
       SET status = 'completed',
           ended_at = COALESCE(ended_at, UTC_TIMESTAMP())
       WHERE id = ?`,
      [callId]
    );
    await finalizeVoiceCall(callId, { status: "completed" });
  }
  return {
    callId,
    leadId: call?.lead_id || null,
    dealershipId: call?.dealership_id || null,
    ...result,
  };
}

/** Every spoken / listening reply follows the language saved on this turn (Twilio Gather + Say es-US / en-US). */
async function handleTurn(callId, text, options = {}) {
  const startedAt = Date.now();
  const result = await runTurn(callId, text, options);
  if (result?.leadId && (result.action === "say_listen" || result.action === "hangup")) {
    result.language = (await getLeadLanguage(result.leadId)) === "es" ? "es" : "en";
  }
  if (result?.action === "say_listen") result.acceptDigits = true;
  if (result?.action === "say_listen" && result.say) voiceBrowse.rememberReply(callId, result.say);
  if (result?.action === "hangup") voiceBrowse.endCallState(callId);
  const elapsedMs = Date.now() - startedAt;
  if (result && typeof result === "object") result.turnMs = elapsedMs;
  console.log(
    `[VOICE] turn call=${callId} ${elapsedMs}ms lang=${result?.language || "en"} action=${result?.action || ""}`
  );
  return result;
}

/** A booking question asked again, in other words. */
function repeatBookingLine(line, lang) {
  const swaps = lang === "es"
    ? [
        [/¿Cuál es su nombre completo\?/, "¿Me dice su nombre completo?"],
        [/¿Qué día y hora le funciona\?/, "¿Qué día y hora le queda mejor?"],
        [/¿A qué hora le funciona/, "¿A qué hora le funciona mejor"],
        [/^Perfecto,/, "Muy bien,"],
      ]
    : [
        [/What's your full name\?/, "Could I get your full name?"],
        [/What day and time works for you\?/, "What day and time suits you best?"],
        [/What time works/, "What time works best"],
        [/^Perfect,/, "Sounds good,"],
      ];
  const next = swaps.reduce((acc, [re, to]) => acc.replace(re, to), line);
  if (next !== line) return next;
  return lang === "es" ? `Disculpe, necesito confirmarlo. ${line}` : `Sorry, I just need to confirm this. ${line}`;
}

async function runTurn(callId, text, { digits = "" } = {}) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  if (["completed", "missed", "failed"].includes(String(call.status || ""))) {
    return { callId, leadId: call.lead_id, ...actionHangup(HANGUP_LINE) };
  }

  const dealer = await loadDealer(call.dealership_id);
  const dtmf = String(digits || "").trim();
  const spoken = String(text || "").trim();

  // Keypad works in both languages, on any turn: 1 = English, 2 = Spanish.
  const key = dtmf || (/^[12]$/.test(spoken) ? spoken : "");
  if (key === "1" || key === "2") {
    const switchTo = key === "2" ? "es" : "en";
    const line = switchTo === "es" ? await spanishSwitchLine(call.lead_id) : EN_SWITCH_LINE;
    await setLeadLanguage(call.lead_id, switchTo);
    await saveTurn(call.lead_id, "CUSTOMER", key);
    await saveTurn(call.lead_id, "AI", line);
    return {
      callId,
      leadId: call.lead_id,
      dealershipId: call.dealership_id,
      ...actionSayListen(line, { language: switchTo, acceptDigits: true }),
    };
  }

  if (spoken) await saveTurn(call.lead_id, "CUSTOMER", spoken);

  // The saved language is only a hint: every turn can switch it, both ways.
  // Asking for a "Spanish speaker" means the AI talks Spanish — never a transfer.
  if (spoken) {
    const request = detectLanguageRequest(spoken);
    await detectAndSaveLeadLanguage(call.lead_id, spoken);
    const switchLine =
      request === "en" && isEnglishLanguageRequest(spoken)
        ? EN_SWITCH_LINE
        : request === "es" && isSpanishLanguageRequest(spoken)
          ? await spanishSwitchLine(call.lead_id)
          : "";
    if (switchLine) {
      await saveTurn(call.lead_id, "AI", switchLine);
      return {
        callId,
        leadId: call.lead_id,
        dealershipId: call.dealership_id,
        ...actionSayListen(switchLine, { language: request, acceptDigits: true }),
      };
    }
  }

  const lang = await getLeadLanguage(call.lead_id);

  if (!spoken) {
    if (String(call.status || "") === "reask") {
      return hangUp(callId, lang === "es" ? SYSTEM_ES.silence : SILENCE_GOODBYE_LINE);
    }
    const again = actionSayListen(lang === "es" ? SYSTEM_ES.repeat : REPEAT_LINE, {
      language: lang,
    });
    await markCall(call.id, { status: "reask" });
    await saveTurn(call.lead_id, "AI", again.say);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...again };
  }

  if (String(call.status || "") === "reask") {
    await markCall(call.id, { status: "ai_active" });
  }

  if (HANGUP_RE.test(spoken) && String(call.status || "") !== "sms_consent") {
    return hangUp(callId, lang === "es" ? SYSTEM_ES.hangup : HANGUP_LINE);
  }
  voiceBrowse.rememberCallerLine(callId, spoken, extractSpokenName(spoken));
  if (voicePolish.isGoodbye(spoken) && String(call.status || "") !== "sms_consent") {
    return hangUp(callId, voicePolish.goodbyeLine(lang));
  }
  if (
    dealer &&
    !isWithinBusinessHours(dealer) &&
    String(call.status || "") !== "sms_consent" &&
    voicePolish.isClosing(spoken)
  ) {
    const prevClosed = await voiceBrowse.lastAiReply(callId, call.lead_id);
    if (/\b(?:we're closed|we are closed|estamos cerrados|call you back|le (?:llamará|llamara|devuelve))\b/i.test(prevClosed)) {
      return hangUp(callId, voicePolish.goodbyeLine(lang));
    }
  }

  if (String(call.status || "") === "sms_consent") {
    const decision = classifyConfirmation(spoken);
    const connect = lang === "es" ? SYSTEM_ES.transfer : TRANSFER_LINE;
    if (decision === "no") {
      return doTransfer(call, dealer, spoken, connect);
    }
    if (decision === "yes") {
      await saveVoiceConsent(call.lead_id, callId);
      return doTransfer(call, dealer, spoken, connect);
    }
    const again = actionSayListen(lang === "es" ? SYSTEM_ES.consent : CONSENT_LINE, {
      language: lang,
    });
    await saveTurn(call.lead_id, "AI", again.say);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...again };
  }

  const callMem = parseBookingMemory(call.booking_memory, call.from_number || "");
  if (String(call.booking_stage || "") === "transfer_offered") {
    await saveCallState(call, { stage: null });
    if (!callMem.bookingConfirmed && buyerAgrees(spoken)) {
      return transferCall(callId, spoken);
    }
  }

  const askedSpanish =
    isSpanishLanguageRequest(spoken) ||
    (/(español|espanol|spanish)/iu.test(spoken) && TRANSFER_RE.test(spoken));
  if (
    !dealer ||
    (await isAiPaused()) ||
    (!callMem.bookingConfirmed && !askedSpanish && TRANSFER_RE.test(spoken))
  ) {
    return transferCall(callId, spoken);
  }

  if (callMem.outcome === "after_hours_book" && !callMem.slot && CALLBACK_ASK_RE.test(spoken) && !isWithinBusinessHours(dealer)) {
    const when = callbackWhen(nextOpeningInfo(dealer), lang);
    const line = lang === "es"
      ? `Nuestro equipo le devuelve la llamada ${when}, cuando abrimos. ¿Le ayudo con algo más?`
      : `Our team will call you back ${when}, when we open. Anything else I can help with?`;
    await saveTurn(call.lead_id, "AI", line);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...actionSayListen(line, { language: lang }) };
  }

  const spokenTopic = voiceSalesRules.salesTopic(spoken);
  const clockText = normalizeSpokenTime(spoken.replace(/[’‘]/g, "'"));
  const givesClock = /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?|o'?clock)\b|\b(?:at|around|a las?)\s+\d{1,2}(?::\d{2})?\b(?![\d,])/i.test(clockText);
  const prepAside = (spokenTopic === "documents" || spokenTopic === "appraisalTime" ||
    (spokenTopic === "trade" && voiceSalesRules.asksDocuments(spoken))) && !givesClock;
  const haggleAside = !callMem.awaiting && buyerAskedPrices(spoken).length > 0 &&
    voiceBrowse.hagglingOnCall(callId, spoken) &&
    !givesClock;
  const tradeAside = prepAside || haggleAside ||
    String(call.booking_stage || "") === "collecting" &&
    !callMem.awaiting &&
    spokenTopic === "trade" &&
    !/\b(appointment|test drive|come in|visit|book|schedule|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|cita|hoy|ma[nñ]ana)\b/i.test(spoken);

  if (asksAppointmentDuration(spoken)) {
    const say = lang === "es"
      ? "Nuestro equipo le confirma cuánto dura la visita cuando venga."
      : "Our team will confirm how long the visit takes when you come in.";
    await saveTurn(call.lead_id, "AI", say);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...actionSayListen(say, { language: lang }) };
  }

  if (asksStoreAddress(spoken)) {
    const addr = await voiceSalesRules.dealerAddress(dealer.id).catch(() => "");
    let say = addr
      ? (lang === "es" ? `Estamos en ${addr}.` : `We're at ${addr}.`)
      : (lang === "es" ? "Nuestro equipo le confirma la dirección." : "Our team will confirm our address.");
    const bookingAlreadyOpen = ["offered", "collecting", "booked"].includes(String(call.booking_stage || ""));
    if (bookingAlreadyOpen || wantsAppointment(spoken) || asksVisitTime(spoken)) {
      try {
        const appointment = await maybeBookVoiceAppointment(dealer, call, spoken);
        if (appointment?.say) {
          await saveBookingState(call.id, appointment);
          const withBook = `${say} ${appointment.say}`;
          if (withBook.split(/\s+/).filter(Boolean).length <= 38) say = withBook;
        }
      } catch (err) {
        console.error("[VOICE] Address during booking failed:", err.message);
      }
    }
    await saveTurn(call.lead_id, "AI", say);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...actionSayListen(say, { language: lang }) };
  }

  if (asksToLeaveNumber(spoken)) {
    const say = callerIdConfirm(call, lang);
    await saveInventoryAlert({ dealer, leadId: call.lead_id, call, spoken });
    await saveTurn(call.lead_id, "AI", say);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...actionSayListen(say, { language: lang }) };
  }

  try {
    const appointment = tradeAside ? null : await maybeBookVoiceAppointment(dealer, call, spoken);
    const bookingAlreadyOpen = ["offered", "collecting", "booked"].includes(String(call.booking_stage || ""));
    if (
      appointment &&
      !bookingAlreadyOpen &&
      bookingOnlyReply(appointment.say) &&
      (directQuestion(spoken) || /\b(?:features?|specs?|expect|upcoming|soon|phone number|co-?signer)\b/i.test(spoken)) &&
      !askedToVisitOrBook(spoken)
    ) {
      // A question gets an answer first. Booking starts only when the caller asked to visit or book.
    } else if (appointment) {
      await saveBookingState(call.id, appointment);
      if (appointment.memory?.name) voiceBrowse.rememberCallerLine(callId, "", appointment.memory.name);
      if (appointment.booked && !appointment.alreadyBooked && appointment.say) {
        // Booking just completed: say goodbye and hang up (never transfer).
        if (voiceSalesRules.asksDocuments(spoken)) {
          const both = `${voiceSalesRules.documentsLine(spoken, lang)} ${appointment.say}`;
          if (both.split(/\s+/).length <= voiceBrowse.MAX_WORDS) appointment.say = both;
        }
        return hangUp(callId, appointment.say);
      }
      if (appointment.say) {
        if (spokenTopic === "appraisalTime") {
          const both = `${lang === "es" ? "Nuestro equipo revisa la evaluación con usted en persona." : "Our team will go over the appraisal with you in person."} ${appointment.say}`;
          if (both.split(/\s+/).length <= voiceBrowse.MAX_WORDS) appointment.say = both;
        } else if (spokenTopic === "documents" || (spokenTopic === "trade" && voiceSalesRules.asksDocuments(spoken))) {
          const prep = voiceSalesRules.documentsLine(spoken, lang);
          const short = spokenTopic === "trade"
            ? lang === "es" ? "Traiga su licencia y los papeles del intercambio." : "Bring your license and trade-in papers."
            : lang === "es" ? "Traiga licencia, comprobante de ingresos, seguro y papeles del intercambio." : "Bring your license, proof of income, insurance and any trade-in papers.";
          const both = [prep, short].map((p) => `${p} ${appointment.say}`).find((s) => s.split(/\s+/).length <= voiceBrowse.MAX_WORDS);
          if (both) appointment.say = both;
        } else if (voiceSalesRules.salesTopic(spoken) === "trade" && !/trade|apprais|intercambio|eval/i.test(appointment.say)) {
          appointment.say = `${lang === "es" ? "Traiga su intercambio y lo evaluamos en persona." : "Bring your trade-in for an in-person appraisal."} ${appointment.say}`;
        }
        const prevLine = await voiceBrowse.lastAiReply(callId, call.lead_id);
        if (prevLine && prevLine === appointment.say) {
          appointment.say = repeatBookingLine(appointment.say, lang);
        }
        appointment.say = voicePolish.polishReply(appointment.say, { lang });
        const booked = actionSayListen(appointment.say, { language: lang });
        await saveTurn(call.lead_id, "AI", booked.say);
        return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...booked };
      }
    }
  } catch (err) {
    console.error("[VOICE] Phone appointment failed:", err.message);
  }

  const knownCar = await discussedCarLabel(dealer, call.lead_id);
  let reply = knownCar
    ? answerAboutDiscussedCar(knownCar, lang)
    : "I can help with that. What car are you looking at?";
  try {
    reply = await spokenReply(dealer, call.lead_id, spoken, { callId });
  } catch (err) {
    console.error("[VOICE] Brain turn failed:", err.message);
  }
  if (asksWhatCar(reply) && (knownCar || directQuestion(spoken))) {
    reply = knownCar
      ? answerAboutDiscussedCar(knownCar, lang)
      : (lang === "es" ? "Nuestro equipo le confirma eso." : "Our team will confirm that.");
  }
  if (
    voiceSalesRules.salesTopic(spoken) === "trade" &&
    !/trade|apprais|intercambio|tasa|eval|valor/i.test(String(reply || ""))
  ) {
    reply = lang === "es"
      ? "Nuestro equipo evalúa su intercambio en persona. ¿Quiere agendar una visita?"
      : "Our team will appraise your trade-in in person. Want to set up a visit?";
  }
  if (offersSpanishSpeaker(reply)) {
    await setLeadLanguage(call.lead_id, "es");
    reply = await spanishSwitchLine(call.lead_id);
  } else if (DEAD_END_CONNECT_RE.test(String(reply || ""))) {
    reply = bookAfterMissLine({
      lang: (await getLeadLanguage(call.lead_id)) === "es" ? "es" : lang,
      smsSent: false,
    });
  }
  let bookingLine = false;
  try {
    const fresh = (await loadCall(callId)) || call;
    const guarded = await guardVoiceReply(dealer, fresh, reply);
    if (guarded) {
      await saveBookingState(call.id, guarded);
      if (guarded.say) reply = guarded.say;
      bookingLine = Boolean(guarded.blocked);
      if (guarded.blocked) console.log(`[VOICE] Booking guard blocked a false "booked" reply on ${callId}.`);
    }
  } catch (err) {
    console.error("[VOICE] Booking guard failed:", err.message);
  }
  const speakLang = (await getLeadLanguage(call.lead_id)) === "es" ? "es" : lang;
  const callerLines = [...voiceBrowse.callerMemory(callId).lines, callMem.name].filter(Boolean);
  const polish = (line) => voicePolish.polishReply(line, { lang: speakLang, callerLines });
  reply = polish(reply);
  // Repeat guard: a reply that is the same or very close to the last one is replaced by a fresh answer.
  try {
    const prevAi = await voiceBrowse.lastAiReply(callId, call.lead_id);
    const recap = /^(That's everything we have right now|Same cars as before|No hay más por ahora|Siguen siendo los mismos)/.test(String(reply || ""));
    if (prevAi && prevAi === reply && voiceBrowse.isExemptReply(reply)) {
      reply = repeatBookingLine(reply, speakLang);
    }
    if (!bookingLine && !recap && voiceBrowse.isRepeat(prevAi, reply) && voicePolish.isClosing(spoken)) {
      return hangUp(callId, voicePolish.goodbyeLine(speakLang));
    } else if (!bookingLine && !recap && voiceBrowse.isRepeat(prevAi, reply) && [COUNTEROFFER_EN, COUNTEROFFER_ES].includes(reply)) {
      reply = speakLang === "es" ? COUNTEROFFER_ALT_ES : COUNTEROFFER_ALT_EN;
    } else if (!bookingLine && !recap && !voiceBrowse.isExemptReply(reply) && voiceBrowse.isRepeat(prevAi, reply)) {
      let next = "";
      const shopping = !voiceBrowse.hagglingOnCall(callId, spoken) &&
        (voiceBrowse.isBrowseAsk(spoken) || voiceBrowse.budgetAsk(spoken) || voiceBrowse.lifestyleAsk(spoken).length);
      const ruled = voiceSalesRules.salesTopic(spoken) || voiceSalesRules.doubleQuestion(spoken) ||
        voiceSalesRules.asksAddress(spoken) || voiceSalesRules.asksComparison(spoken);
      if (!asksStoreHours(spoken) && !shopping && !ruled) {
        next = await spokenReply(dealer, call.lead_id, spoken, { callId, avoidReply: prevAi });
        if (/^\s*(hi|hello|hola|buenas)[,!.]?\s+(thanks for calling|gracias por)/i.test(next)) next = "";
        const guarded = await guardVoiceReply(dealer, (await loadCall(callId)) || call, next);
        if (guarded?.blocked) next = "";
        else if (guarded?.say) next = guarded.say;
      }
      next = next ? polish(next) : "";
      if (ruled) {
        reply = voiceSalesRules.rephraseRules(reply, speakLang);
      } else {
        reply = next && !voiceBrowse.isRepeat(prevAi, next) ? next : voiceBrowse.rephrase(reply, speakLang, prevAi);
      }
      if (voiceBrowse.isRepeat(prevAi, reply)) reply = voiceBrowse.rephrase(reply, speakLang, prevAi);
      if (voiceBrowse.isRepeat(prevAi, reply)) {
        reply = speakLang === "es"
          ? "Nuestro equipo con gusto le ayuda con eso cuando venga. ¿Qué día le queda bien?"
          : "Our team would be glad to help with that when you visit. Which day suits you?";
      }
    }
  } catch (err) {
    console.error("[VOICE] Repeat guard failed:", err.message);
  }
  reply = polish(reply);
  if (!bookingLine) {
    const soften = (line) => voiceBrowse.softenVisitPitch({
      dealer,
      callId,
      buyerText: spoken,
      reply: line,
      lang: speakLang,
    });
    reply = await soften(reply);
    try {
      const prevAi = await voiceBrowse.lastAiReply(callId, call.lead_id);
      if (prevAi && voiceBrowse.isRepeat(prevAi, reply) && !voiceBrowse.isExemptReply(reply)) {
        const closer = speakLang === "es" ? "¿Qué más le gustaría saber?" : "What else would you like to know?";
        const stem = String(reply || "").trim();
        const withCloser = /[?]$/.test(stem) ? `${stem} ${closer}` : `${stem.replace(/[.!]\s*$/, "")}. ${closer}`;
        if (!voiceBrowse.isRepeat(prevAi, withCloser) && withCloser.split(/\s+/).filter(Boolean).length <= 38) reply = withCloser;
      }
    } catch (err) {
      console.error("[VOICE] Visit-pitch repeat guard failed:", err.message);
    }
  }
  if (asksWhatCar(reply)) {
    const carNow = knownCar || (await discussedCarLabel(dealer, call.lead_id));
    if (carNow || directQuestion(spoken)) {
      reply = carNow
        ? answerAboutDiscussedCar(carNow, speakLang)
        : (speakLang === "es" ? "Nuestro equipo le confirma eso." : "Our team will confirm that.");
    }
  }
  reply = stripConditionClaims(reply, speakLang);
  if (refuseNumber(reply)) reply = callerIdConfirm(call, speakLang);
  if (promisesInventoryText(reply) || futureInventoryAsk(spoken) || (await inventoryAlertExists(call.lead_id))) {
    await saveInventoryAlert({ dealer, leadId: call.lead_id, call, spoken });
  }
  reply = speakForPhone(reply, { maxSentences: 2, maxWords: 38, maxChars: 280 });
  const result = actionSayListen(reply, { language: speakLang });
  await saveTurn(call.lead_id, "AI", result.say);
  return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
}

module.exports = {
  startCall,
  handleTurn,
  handleStaffResult,
  handleDialResult,
  transferCall,
  whisperForCall,
  hangUp,
  greetingFor,
  speakForPhone,
  whisperLine,
  isDollarNudge,
};
