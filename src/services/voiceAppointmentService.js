/**
 * STEP 7 phone appointment booking + STEP 10.5-E booking memory + F confirmations.
 * A booked phone appointment is saved on the lead for the later showroom visit.
 * Memory (name / phone / day-time asked + collected on THIS call) is kept by
 * voiceEngine on voice_calls.booking_memory so no booking question repeats.
 * STEP F: the phone appointment is only created after the caller states their
 * full name on the call AND confirms the phone number read back to them.
 */
const Appointment = require("../models/Appointment");
const Lead = require("../models/Lead");
const { normalizePhone } = require("../utils/smsPhone");
const {
  claimsBooked,
  classifyConfirmation,
  buyerAgrees,
} = require("./bookingGuard");
const {
  extractRequestedSlot,
  findHost,
  listOpenSlots,
  normalizeSpokenTime,
  spanishLabelForSlot,
} = require("./smsSalesFlow");
const { hoursFromDealer } = require("./dealerHours");
const { detectAndSaveLeadLanguage } = require("./languageService");

/** Slot label in the caller's language ("Thursday at 10:00 AM" / "el jueves a las diez de la mañana"). */
function slotSay(slot, lang = "en") {
  if (!slot) return "";
  if (lang !== "es") return slot.label;
  return slot.labelEs || spanishLabelForSlot(slot) || slot.label;
}

const CANCEL_RE =
  /(?:^|[^\p{L}])(cancel|never ?mind|forget it|change my mind|stop booking|don'?t book|cancela|cancelar|olv[ií]dalo|no\s+agend)(?=$|[^\p{L}])/iu;
const DAY_WORD_RE =
  /(?:^|[^\p{L}])(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hoy|ma[nñ]ana|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?=$|[^\p{L}])/iu;

const NAME_STOP_WORDS = new Set([
  "today", "tomorrow", "monday", "tuesday", "wednesday", "thursday", "friday",
  "saturday", "sunday", "appointment", "test", "drive", "book", "schedule",
  "visit", "come", "in", "yes", "yeah", "yep", "no", "nope", "okay", "ok",
  "sure", "please", "thanks", "thank", "hi", "hello", "hey",
  "looking", "interested", "calling", "want", "wanna", "trying", "about",
  "here", "for", "a", "an", "the", "to", "at", "on", "is", "am", "my",
  "name", "isn", "was", "were", "this", "that", "what", "are", "your",
  "you", "do", "does", "can", "could", "would", "when", "how", "much",
  "it", "there", "any", "and", "sounds", "sound", "great", "good", "perfect",
  "works", "work", "fine", "cool", "awesome", "alright", "right", "correct",
  "deal", "lets", "let's", "do", "that's", "thats", "me",
  "hoy", "manana", "mañana", "lunes", "martes", "miercoles", "miércoles",
  "jueves", "viernes", "sabado", "sábado", "domingo", "cita", "visita",
  "agendar", "reservar", "prueba", "manejo", "si", "sí", "dale", "claro",
  "gracias", "hola", "nombre", "apellido", "completo", "bueno", "perfecto",
  "vale", "listo", "me", "llamo", "soy",
  "actually", "really", "real", "sorry", "but", "with", "wait", "oops", "um", "uh", "oh",
  "spelled", "realidad", "perdón", "perdon",
]);

// Words that mean the caller is describing a request, not giving a name.
const NOT_A_NAME_RE =
  /(?:^|[^\p{L}])(call|callback|call[\s-]?back|someone|somebody|anyone|salesperson|manager|wondering|curious|hoping|thinking|trying|asking|checking|looking|interested|calling|need|needs|have|has|got|going|gonna|wanting|planning|considering|shopping|searching|ready|available|busy|closed|later|soon|morning|afternoon|evening|tonight|weekend|here|there|car|truck|suv|vehicle|price|trade|financing|warranty|address|number|phone|unsure|confused|worried|concerned|excited|afraid|able|unable|aware|finished|the|an|from|whether|because|very|kinda|already|also|only|just|still|not|never|always|maybe|probably|definitely|currently|mainly|mostly|basically|simply|honestly|literally|totally|really|actually|i'm|im|you|your|we|they|she|it|my|our|their|this|that|these|those|what|when|where|which|who|why|how|is|are|was|were|be|been|would|could|should|does|did|and|or|but|with|for|to|at|on|in|about|up|out|off|over|under|into|than|then|like|llamada|llamando|buscando|interesado|interesada|pensando|preguntando|quiero|necesito|tengo|estoy|para|por|con|una|que|carro|troca|guagua|precio)(?=$|[^\p{L}])/iu;

// Everyday words a caller says about themselves ("I'm flexible", "it's urgent").
const COMMON_WORDS = new Set((
  "flexible open free available busy ready sure unsure certain positive confident glad happy pleased excited eager keen thrilled " +
  "interested curious willing hesitant skeptical doubtful undecided indecisive confused lost stuck tired hungry broke nervous anxious " +
  "serious committed motivated determined prepared set done finished good fine okay ok great perfect awesome cool alright excellent " +
  "amazing wonderful fantastic nice lovely ideal convenient possible impossible likely unlikely true false correct right wrong " +
  "new old used local nearby close far away outside inside home alone together early late late-ish urgent important necessary " +
  "expensive cheap affordable pricey high low fair reasonable unreasonable negotiable firm final best better worse worst " +
  "first second third next last same different other another mine yours ours theirs his hers " +
  "working driving walking talking thinking wondering hoping trying looking checking asking planning considering shopping searching " +
  "buying selling paying trading financing waiting coming going heading leaving arriving staying sitting standing running " +
  "saying telling asking hearing listening seeing watching reading writing calling texting emailing " +
  "gonna wanna gotta gotta kinda sorta maybe probably definitely absolutely totally completely really actually honestly " +
  "around about near between before after during until since while because although though if unless whether " +
  "someone somebody anyone anybody everyone everybody nobody nothing something anything everything " +
  "person people man woman customer buyer seller owner driver dealer dealership store shop " +
  "today tomorrow tonight yesterday morning afternoon evening night noon midnight weekend weekday week month year days " +
  "time times hour hours minute minutes moment schedule appointment visit meeting " +
  "car cars truck trucks suv sedan vehicle vehicles model make cost money budget deal offer payment loan credit " +
  "flexible disponible ocupado ocupada listo lista seguro segura contento contenta feliz interesado interesada cliente comprador " +
  "nuevo nueva aqui alla cerca lejos temprano tarde ahora luego despues siempre nunca tambien solo " +
  "un una en con por para que mi su tu es soy esta estoy"
).split(/\s+/));

function hasCommonWord(name) {
  const first = String(name || "").toLowerCase().split(/\s+/)[0] || "";
  return COMMON_WORDS.has(first.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
}

/** A candidate after "I'm" / "it's" / "this is": cut at a trailing clause and reject non-names. */
function looksLikeName(raw) {
  const src = String(raw || "")
    .trim()
    .replace(/^(?:actually|really|just|also)\s+/i, "")
    .split(/\s+(?:and|but|calling|here|from|looking|interested|y|pero|llamo|busco)\b/i)[0]
    .trim();
  if (!src || /^a\s/i.test(src) || NOT_A_NAME_RE.test(src)) return "";
  const name = cleanSpokenName(src);
  return name && !hasCommonWord(name) ? name : "";
}

const VISIT_TIME_ASK_RE =
  /\b(?:when|how soon|what time|what day|which day)\s+(?:can|could|should|may|might)\s+(?:i|we)\s+(?:come|stop|swing|drop|visit|see|check|look|test|schedule|book|head|go|be there|get there|pop)\b|\b(?:best|good|right)\s+time\s+(?:for me\s+)?to\s+(?:come|stop|swing|drop|visit|see|check|test)\b|\bwhen(?:'s| is| would be)\s+(?:a\s+)?(?:good|the best|best)\s+time\b|\b(?:cuando|a que hora|que dia)\s+(?:puedo|podemos|podria|podriamos)\s+(?:ir|pasar|venir|visitar\w*|ver\w*|llegar|agendar|hacer)\b|\b(?:mejor|buen)\s+(?:momento|hora|horario)\s+para\s+(?:ir|pasar|venir|ver)\b/;

const VISIT_INTENT_RE =
  /\b(?:come|stop|swing|drop|head|pop)\s+(?:in|by|over|down)\b|\b(?:visit|test drive|see it|check it out|ir a ver\w*|pasar a ver\w*|venir|visitar\w*)\b/;
const WHEN_ASK_RE =
  /\b(?:what|which)\s+(?:time|day)\s+(?:works?|is best|would work|is good|do you (?:open|close)|are you open)\b|\bwhen\s+(?:works?|would work|is best|are you open)\b|\b(?:what are|what's)\s+your hours\b|\b(?:que|a que)\s+hora\s+(?:le funciona|le queda|es mejor|abren|cierran)\b|\bcuando\s+(?:le funciona|abren)\b/;

/** "When can I stop by?" / "¿Cuándo puedo pasar?" / "I'd like to come by. What time works for you?" */
function asksVisitTime(text) {
  const src = String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[’‘]/g, "'").toLowerCase();
  if (/\b(call (?:me|back)|callback|llam\w*)\b/.test(src)) return false;
  if (VISIT_TIME_ASK_RE.test(src) || (VISIT_INTENT_RE.test(src) && WHEN_ASK_RE.test(src))) return true;
  // "Yes, what time works for you today?" answers an invitation to visit.
  return /\b(?:what|which)\s+(?:time|day)\s+(?:works?|would work|is best|is good|is convenient)\b|\b(?:a )?que hora\s+(?:le funciona|le queda|es mejor)\b/.test(src);
}

function foldVisit(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

/** Asking for facts first is not a request to book, even if the caller mentions a visit. */
function infoBeforeVisit(text) {
  const blob = foldVisit(text);
  return /\b(?:features?|specs?|price|details|mileage|carfax|warranty|condition|caracteristicas|precio)\b/.test(blob) &&
    /\b(?:before|first|antes)\b/.test(blob) &&
    !/\b(?:book|schedule|test drive|agendar)\b/.test(blob);
}

/** "Come in soon" is future inventory. "Before I come in" is a question, not a visit request. */
function comeInMeansVisit(text) {
  const blob = foldVisit(text);
  if (!/\b(?:come|coming) in\b/.test(blob)) return false;
  if (/\b(?:come|coming) in soon\b/.test(blob)) return false;
  if (/\b(?:expect|upcoming|arriv\w*|inventory|get any|have any)\b/.test(blob) && /\b(?:come|coming) in\b/.test(blob)) return false;
  if (/\bbefore\b[\s\S]{0,48}\b(?:come|coming) in\b/.test(blob)) return false;
  if (infoBeforeVisit(blob)) return false;
  return true;
}

function wantsAppointment(text) {
  const blob = String(text || "").toLowerCase();
  if (!blob) return false;
  if (infoBeforeVisit(blob)) {
    return /\b(test drive|book|schedule)\b/.test(blob) ||
      /(?:^|[^\p{L}])(prueba\s+de\s+manejo|agendar|reservar)(?=$|[^\p{L}])/iu.test(blob);
  }
  return (
    /\b(appointment|test drive|visit|book|schedule)\b/.test(blob) ||
    comeInMeansVisit(blob) ||
    /(?:^|[^\p{L}])(cita|prueba\s+de\s+manejo|visitar|agendar|reservar|venir)(?=$|[^\p{L}])/iu.test(blob) ||
    (Boolean(detectDayWord(blob)) &&
      /\b\d{1,2}(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)?\b/.test(normalizeSpokenTime(blob))) ||
    (VISIT_INTENT_RE.test(blob.normalize("NFD").replace(/[\u0300-\u036f]/g, "")) &&
      (Boolean(detectDayWord(blob)) ||
        /\b(?:at|around|a las?)\s+\d{1,2}(?::\d{2})?\b(?![\d,])|\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?|o'?clock)\b/.test(
          normalizeSpokenTime(blob.replace(/[’‘]/g, "'"))
        )) &&
      !/\$|\b(?:call|llam)/.test(blob))
  );
}

function emptyBookingMemory(fromNumber = "") {
  return {
    name: "",
    phone: normalizePhone(fromNumber) || "",
    phoneConfirmed: false,
    phoneConfirmAsks: 0,
    bookingConfirmed: false,
    transferRequested: false,
    outcome: null,
    slot: null,
    dayWord: "",
    awaiting: null,
    asked: { name: false, lastName: false, phone: false, slot: false, phoneConfirm: false },
  };
}

function parseBookingMemory(raw, fromNumber = "") {
  const memory = emptyBookingMemory(fromNumber);
  if (!raw) return memory;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object") return memory;
    if (typeof parsed.name === "string") memory.name = parsed.name.trim();
    if (typeof parsed.phone === "string" && parsed.phone.trim()) {
      memory.phone = normalizePhone(parsed.phone) || parsed.phone.trim();
    }
    memory.phoneConfirmed = Boolean(parsed.phoneConfirmed);
    memory.phoneConfirmAsks = Number(parsed.phoneConfirmAsks) > 0 ? Number(parsed.phoneConfirmAsks) : 0;
    memory.bookingConfirmed = Boolean(parsed.bookingConfirmed);
    memory.transferRequested = Boolean(parsed.transferRequested);
    if (typeof parsed.outcome === "string" && parsed.outcome.trim()) {
      memory.outcome = parsed.outcome.trim();
    }
    if (parsed.slot && parsed.slot.date && parsed.slot.time) {
      memory.slot = {
        date: String(parsed.slot.date),
        time: String(parsed.slot.time),
        label: String(parsed.slot.label || `${parsed.slot.date} ${parsed.slot.time}`),
      };
      if (parsed.slot.labelEs) memory.slot.labelEs = String(parsed.slot.labelEs);
    }
    if (typeof parsed.dayWord === "string") memory.dayWord = parsed.dayWord.trim().toLowerCase();
    if (parsed.awaiting === "lastName" || parsed.awaiting === "phoneConfirm") {
      memory.awaiting = parsed.awaiting;
    }
    if (parsed.asked && typeof parsed.asked === "object") {
      memory.asked = {
        name: Boolean(parsed.asked.name),
        lastName: Boolean(parsed.asked.lastName),
        phone: Boolean(parsed.asked.phone),
        slot: Boolean(parsed.asked.slot),
        phoneConfirm: Boolean(parsed.asked.phoneConfirm),
      };
    }
  } catch {
    return emptyBookingMemory(fromNumber);
  }
  return memory;
}

function isRealName(value) {
  const name = String(value || "").trim();
  if (!name) return false;
  if (/^\+?\d[\d\s().-]*$/.test(name)) return false;
  return !["voice caller", "caller", "customer", "unknown"].includes(name.toLowerCase());
}

function nameWords(name) {
  return String(name || "").trim().split(/\s+/).filter(Boolean);
}

/** "305-979-4934" for read-back; falls back to the raw number. */
function formatSpokenPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (local.length === 10) {
    return `${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}`;
  }
  return String(phone || "").trim();
}

function titleWords(text) {
  return String(text || "")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

function cleanSpokenName(raw) {
  const words = String(raw || "")
    .toLowerCase()
    .replace(/[^a-záéíóúüñ' -]/gi, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !NAME_STOP_WORDS.has(w) && w.length >= 2);
  if (!words.length || words.length > 3) return "";
  return titleWords(words.join(" "));
}

const NAME_CORRECTION_RE =
  /(?:^|[^\p{L}])(sorry|said it wrong|i meant|actually|correction|no,? it'?s|it'?s spelled|spelled|with an? [a-z](?![\p{L}])|my (?:real |actual )?name is|real name|perd[oó]n|me equivoqu[eé]|quise decir|en realidad|se escribe|con (?:una? )?[a-z](?![\p{L}])|me llamo|mi nombre es|mi nombre real)/iu;

/** "with a Z" / "con Z" spelling hint from a name correction, echoed back to the caller. */
function spellingHint(text, lang = "en") {
  const src = String(text || "");
  const en = src.match(/(?:^|[^\p{L}])with (an?) ([a-z])(?![\p{L}])/iu);
  if (en) return lang === "es" ? `con ${en[2].toUpperCase()}` : `with ${en[1].toLowerCase()} ${en[2].toUpperCase()}`;
  const es = src.match(/(?:^|[^\p{L}])con (?:una? )?([a-z])(?![\p{L}])/iu);
  if (es) return lang === "es" ? `con ${es[1].toUpperCase()}` : `with a ${es[1].toUpperCase()}`;
  return "";
}

/** Name said on the call: "My name is Jane Doe", "Me llamo Juan", or a bare answer. */
function extractSpokenName(text, { expectName = false } = {}) {
  const src = String(text || "").replace(/[’‘]/g, "'").trim();
  if (!src) return "";
  // A correction wins over the name it corrects ("Mickey Mouse, but it's actually Carlos Mendez").
  const corrected = src.match(
    /(?:^|[^\p{L}])(?:(?:it'?s|it is|name is|name'?s)\s+actually|actually,?\s+(?:it'?s|it is|i'?m|i am|my name is)|my (?:real|actual) name is|real name'?s|en realidad (?:me llamo|soy|es)|mi nombre real es)\s+([\p{L}][\p{L}' -]{1,40})/iu
  );
  if (corrected) {
    const cleaned = looksLikeName(corrected[1]);
    if (cleaned) return cleaned;
  }
  const explicit = src.match(
    /(?:^|[^\p{L}])(?:my (?:full )?name is|full name is|name'?s|me llamo|mi nombre (?:completo )?es)\s+([\p{L}][\p{L}' -]{1,40})/iu
  );
  if (explicit) {
    const cleaned = looksLikeName(explicit[1]) || cleanSpokenName(explicit[1].split(/\s+(?:and|but|y|pero)\s+/i)[0]);
    if (cleaned) return cleaned;
  }
  const named = src.match(
    /(?:^|[^\p{L}])(it'?s|this is|call me|i'?m|i am|soy)\s+([\p{L}][\p{L}' -]{1,40})/iu
  );
  if (named) {
    const intro = named[1].toLowerCase();
    const firstWord = String(named[2] || "").trim().replace(/^(?:actually|really)\s+/i, "").split(/\s+/)[0].toLowerCase();
    const callback = intro === "call me" && /^(back|later|tomorrow|today|when|anytime|at|on)\b/.test(firstWord);
    if (!callback && ![
      "looking", "interested", "calling", "want", "trying", "about", "here", "going", "busco",
      "driving", "heading", "coming", "on", "just", "still", "not", "free", "available", "busy",
      "ready", "good", "fine", "sure", "at", "in", "with", "outside", "almost", "leaving", "off",
      "okay", "ok", "great", "perfect", "alright", "all", "too", "so", "very", "really", "pretty",
      "kind", "sort", "open", "closed", "late", "early", "new", "used", "expensive", "cheap",
      "important", "urgent", "possible", "true", "correct", "right", "wrong", "mine", "yours",
    ].includes(firstWord)) {
      const cleaned = looksLikeName(named[2]);
      // "it's ..." is only a name when one was asked for or corrected.
      const loose = /^it'?s$/.test(intro) && !expectName && !NAME_CORRECTION_RE.test(src);
      // "I'm flexible, but ..." describes the caller: a lowercase word after "I'm" is no name unless one was asked for.
      const candidate = String(named[2] || "").trim().replace(/^(?:actually|really)\s+/i, "");
      const capitalized = /^\p{Lu}/u.test(candidate);
      const describing = !capitalized && !NAME_CORRECTION_RE.test(src) &&
        (!expectName || (/^(?:i'?m|i am|it'?s|soy)$/.test(intro) && nameWords(cleaned).length < 2));
      if (cleaned && !loose && !describing) return cleaned;
    }
  }
  if (!expectName) return "";
  const bare = src.replace(/[.!?]+$/, "").trim();
  if (bare.length < 2 || bare.length > 40 || /\d/.test(bare)) return "";
  if (!/^[\p{L}][\p{L}' -]*$/iu.test(bare)) return "";
  if (/(?:^|[^\p{L}])(appointment|test|drive|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|cita|hoy|ma[nñ]ana|lunes|precio|carro|troca|guagua|what|when|where|which|how|looking|interested|calling|want|trying|going)(?=$|[^\p{L}])/iu.test(bare)) {
    return "";
  }
  if (/^(i'?m|i am|this is|me llamo|soy)\b/iu.test(bare)) return "";
  if (NOT_A_NAME_RE.test(bare.replace(/^(?:yes|yeah|sure|okay|ok|no|actually|sorry)\s+/i, ""))) return "";
  const name = cleanSpokenName(bare);
  return name && !hasCommonWord(name) ? name : "";
}

function extractSpokenPhone(text) {
  const src = String(text || "");
  const formatted = src.match(/\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/);
  if (formatted) return normalizePhone(formatted[0]) || "";
  const bare = src.match(/\b\d{10}\b|\b1\d{10}\b/);
  if (bare) return normalizePhone(bare[0]) || "";
  return "";
}

function detectDayWord(text) {
  // "de la mañana" / "por la mañana" / "esta mañana" are morning, not the day tomorrow.
  const dayWords = String(text || "").replace(/(?:(?:de|por|en)\s+)?(?:la|esta)\s+ma[nñ]ana/giu, " ");
  const match = dayWords.match(DAY_WORD_RE);
  return match ? match[1].toLowerCase() : "";
}

function dayPhrase(dayWord, lang = "en") {
  const day = String(dayWord || "").trim().toLowerCase();
  if (lang === "es") {
    if (!day || day === "today" || day === "hoy") return "hoy";
    if (day === "tomorrow" || day === "mañana" || day === "manana") return "mañana";
    return `el ${day}`;
  }
  if (!day || day === "today" || day === "hoy") return "today";
  if (day === "tomorrow" || day === "mañana" || day === "manana") return "tomorrow";
  return `on ${day.charAt(0).toUpperCase()}${day.slice(1)}`;
}

/**
 * Pull name / phone / slot out of one caller utterance into memory, and
 * interpret answers to the pending last-name / phone-confirm questions.
 */
function collectBookingInfo(memory, text, timezone, hours = null) {
  const changed = {
    name: false, nameCorrected: false, phone: false, slot: false, day: false, confirm: false, confirmNo: false,
  };
  const phoneBefore = memory.phone || "";

  let slotRaw = null;
  if (memory.dayWord && !detectDayWord(text)) {
    slotRaw = extractRequestedSlot(`${memory.dayWord} ${text}`, timezone, hours);
  }
  if (!slotRaw) slotRaw = extractRequestedSlot(text, timezone, hours);
  if (slotRaw && !slotRaw.withinHours && hours && !memory.dayWord && !detectDayWord(text)) {
    // "At five o'clock" on a closed day: the same time on the next open day.
    const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const start = new Date(`${slotRaw.date}T12:00:00Z`).getUTCDay();
    for (let step = 1; step < 7; step += 1) {
      const later = extractRequestedSlot(`${dayNames[(start + step) % 7]} at ${slotRaw.time}`, timezone, hours);
      if (later?.withinHours && later.date > slotRaw.date) {
        slotRaw = later;
        break;
      }
    }
  }
  if (slotRaw && slotRaw.withinHours) {
    const next = { date: slotRaw.date, time: slotRaw.time, label: slotRaw.label, labelEs: slotRaw.labelEs };
    if (!memory.slot || memory.slot.label !== next.label) {
      memory.slot = next;
      changed.slot = true;
    }
    memory.dayWord = "";
  } else if (!slotRaw && !memory.slot) {
    const day = detectDayWord(text);
    if (day && day !== memory.dayWord) {
      memory.dayWord = day;
      changed.day = true;
    }
  }

  const spokenPhone = extractSpokenPhone(text);
  if (spokenPhone && spokenPhone !== memory.phone) {
    memory.phone = spokenPhone;
    changed.phone = true;
  }
  if (memory.awaiting === "phoneConfirm" && spokenPhone) {
    if (spokenPhone === phoneBefore && classifyConfirmation(text) === "yes") {
      memory.phoneConfirmed = true;
      memory.awaiting = null;
      changed.confirm = true;
    } else if (spokenPhone !== phoneBefore) {
      memory.phoneConfirmed = false;
    }
  }

  if (memory.awaiting === "lastName" && nameWords(memory.name).length === 1) {
    const cand = extractSpokenName(text, { expectName: true });
    if (cand && cand.toLowerCase() !== memory.name.toLowerCase()) {
      memory.name = nameWords(cand).length >= 2 ? cand : `${memory.name} ${cand}`;
      memory.awaiting = null;
      changed.name = true;
    }
  } else if (!memory.name) {
    // A bare name-like answer counts once a time is set or the name was asked.
    const name = extractSpokenName(text, { expectName: Boolean(memory.asked?.name || memory.slot) });
    if (name) {
      memory.name = name;
      changed.name = true;
      if (NAME_CORRECTION_RE.test(text) && nameWords(name).length >= 2) changed.nameCorrected = true;
    }
  } else if (nameWords(memory.name).length === 1) {
    const cand = extractSpokenName(text, { expectName: true });
    if (cand && nameWords(cand).length >= 2) {
      memory.name = cand;
      changed.name = true;
    }
  } else if (NAME_CORRECTION_RE.test(text)) {
    // "Sorry, it's Carlos Mendez, with a Z" / "No, it's Mendez" / "Perdón, me llamo ..."
    const cand = extractSpokenName(text);
    if (cand && cand.toLowerCase() !== memory.name.toLowerCase()) {
      const current = nameWords(memory.name);
      const words = nameWords(cand);
      memory.name =
        words.length >= 2 || cand.toLowerCase() === current[0].toLowerCase()
          ? cand
          : [...current.slice(0, -1), cand].join(" ");
      changed.name = true;
    }
    if (cand) changed.nameCorrected = true;
  }

  // "Actually, it's Carlos Mendez" fixes the name — it is not a "no" to the number read-back.
  const aboutNumber = /(?:^|[^\p{L}])(number|phone|cell|n[uú]mero|tel[eé]fono|celular)(?=$|[^\p{L}])/iu.test(String(text || ""));
  if (memory.awaiting === "phoneConfirm" && !changed.confirm && !(changed.nameCorrected && !spokenPhone && !aboutNumber)) {
    const decision = classifyConfirmation(text);
    if (decision === "no") {
      memory.awaiting = null;
      changed.confirmNo = true;
    } else if (decision === "yes") {
      memory.phoneConfirmed = true;
      memory.awaiting = null;
      changed.confirm = true;
    }
  }

  return { changed, slotRaw };
}

async function saveLeadName(lead, name) {
  if (!lead?.id || !name || isRealName(lead.customerName)) return;
  try {
    await Lead.update(lead.id, { ...lead, customerName: name });
  } catch (err) {
    console.error("[VOICE] booking name save failed:", err.message);
  }
}

function phoneReadbackLine(memory, lang = "en") {
  const first = nameWords(memory.name)[0] || "";
  const who = first ? `, ${first}` : "";
  const number = formatSpokenPhone(memory.phone);
  if (lang === "es") {
    return `Perfecto${who}, ${slotSay(memory.slot, "es")}. ¿El ${number} es el mejor número para usted?`;
  }
  return `${memory.slot.label}${who}. Is ${number} the best number for you?`;
}

/**
 * Stateful booking turn. `call` is the voice_calls row (lead_id, from_number,
 * booking_stage, booking_memory). Returns null when this turn is not booking,
 * otherwise { say, booked, memory, stage } — say may be null to fall through
 * to the Brain after silently collecting info. voiceEngine persists memory.
 * Booking is only created once slot + stated full name + confirmed phone exist.
 */
async function maybeBookVoiceAppointment(dealer, call, text) {
  const ctx = { ack: "" };
  const result = await bookingTurn(dealer, call, text, ctx);
  if (result?.say && ctx.ack && !result.say.includes(ctx.name)) {
    result.say = `${ctx.ack} ${result.say}`;
  } else if (result && !result.say && ctx.ack) {
    result.say = `${ctx.ack} ${ctx.es ? "¿En qué más le ayudo?" : "What else can I help with?"}`;
  }
  return result;
}

/** "Got it, Carlos Mendez with a Z." — the corrected name, said back in full. */
function nameAckLine(name, text, lang = "en") {
  const hint = spellingHint(text, lang);
  return lang === "es"
    ? `Entendido, ${name}${hint ? ` ${hint}` : ""}.`
    : `Got it, ${name}${hint ? ` ${hint}` : ""}.`;
}

function appointmentSlot(appt) {
  const d = appt?.date;
  const date = d instanceof Date
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
    : String(d || "").slice(0, 10);
  return { date, time: String(appt?.time || "") };
}

/** A visit held for the team on an earlier call (no salesperson was available to host it). */
async function heldVisit(leadId, callId) {
  const pool = require("../config/database");
  const [rows] = await pool.query(
    `SELECT booking_memory, from_number FROM voice_calls
     WHERE lead_id = ? AND id <> ? AND booking_stage = 'booked' AND booking_memory LIKE '%held_pending_host%'
     ORDER BY started_at DESC LIMIT 1`,
    [leadId, String(callId || "")]
  );
  if (!rows[0]) return null;
  const mem = parseBookingMemory(rows[0].booking_memory, rows[0].from_number || "");
  return mem.outcome === "held_pending_host" && mem.slot ? mem.slot : null;
}

/** "Actually, my name is Michael Turner." said when no booking is being collected. */
function nameCorrectedOutsideBooking(text) {
  const src = String(text || "").replace(/[’‘]/g, "'");
  if (/[?¿]/.test(src)) return "";
  if (!/(sorry|actually|said it wrong|real name|i meant|correction|spelled|with an? [a-z]\b|en realidad|perd[oó]n|me equivoqu[eé]|nombre real)/i.test(src)) return "";
  const explicit = /\b(?:name is|name's|me llamo|mi nombre (?:real )?es)\b/i.test(src);
  if (!explicit && !/(?:it'?s|soy)\s+(?:actually\s+)?[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+/.test(src)) return "";
  const name = extractSpokenName(src);
  if (nameWords(name).length < 2) return "";
  const { tokenize, namesSomeCar } = require("./brain/inventoryMatchService");
  return namesSomeCar(tokenize(name)) ? "" : name;
}

async function bookingTurn(dealer, call, text, ctx) {
  if (!dealer?.id || !call?.lead_id) return null;
  const stage = String(call.booking_stage || "");
  const timezone0 = dealer.timezone || "America/New_York";
  const hours = hoursFromDealer(dealer);
  const acceptsOffer =
    stage === "offered" &&
    (buyerAgrees(text) ||
      Boolean(extractRequestedSlot(text, timezone0, hours)) ||
      Boolean(extractSpokenName(text)));
  const inBooking = stage === "collecting" || acceptsOffer;
  const visitTimeAsk = asksVisitTime(text);
  const correctedOutside = !inBooking ? nameCorrectedOutsideBooking(text) : "";
  if (correctedOutside && (stage === "booked" || (!visitTimeAsk && !wantsAppointment(text)))) {
    const lang = await detectAndSaveLeadLanguage(call.lead_id, text);
    const memory = parseBookingMemory(call.booking_memory, call.from_number || "");
    memory.name = correctedOutside;
    const lead = await Lead.findById(call.lead_id);
    if (lead?.id) {
      await Lead.update(lead.id, { ...lead, customerName: correctedOutside })
        .catch((err) => console.error("[VOICE] booking name save failed:", err.message));
    }
    const more = lang === "es" ? "¿En qué más le ayudo?" : "What else can I help with?";
    return {
      booked: false,
      say: `${nameAckLine(correctedOutside, text, lang)} ${more}`,
      memory,
      stage: stage || null,
    };
  }
  if (!inBooking && !visitTimeAsk && !wantsAppointment(text)) return null;

  const leadId = call.lead_id;
  const timezone = dealer.timezone || "America/New_York";
  const lang = await detectAndSaveLeadLanguage(leadId, text);
  const es = lang === "es";
  const memory = parseBookingMemory(call.booking_memory, call.from_number || "");

  const lead = await Lead.findById(leadId);
  // NOTE (Step F): a name already on the lead is NOT treated as collected —
  // the caller must still state their full name on this call.
  if (!memory.phone && lead?.customerPhone) {
    memory.phone = normalizePhone(lead.customerPhone) || memory.phone;
  }

  if (CANCEL_RE.test(String(text || ""))) {
    return {
      booked: false,
      cancelled: true,
      say: es
        ? "Sin problema, no agendo esa cita. ¿En qué más le ayudo?"
        : "No problem, I won't book that appointment. What else can I help with?",
      memory: emptyBookingMemory(call.from_number || ""),
      stage: null,
    };
  }

  const existing = await Appointment.findByLead(leadId);
  if (existing) {
    if (stage === "booked") {
      const asksWhen = visitTimeAsk || /\b(confirm|still|what time|when|calendar|scheduled|booked|confirmad|sigue|a qu[eé] hora|cu[aá]ndo)\b/i.test(String(text || ""));
      if (!asksWhen) return null;
      const { spokenAppointment } = require("./brain/voicePromptLayer");
      const when = es
        ? spanishLabelForSlot(appointmentSlot(existing)) || spokenAppointment(existing, timezone)
        : spokenAppointment(existing, timezone);
      return {
        booked: true,
        alreadyBooked: true,
        say: es ? `Claro, su cita es ${when}.` : `Of course, your appointment is ${when}.`,
        memory,
        stage: "booked",
      };
    }
    const { spokenAppointment } = require("./brain/voicePromptLayer");
    const whenSpoken = es
      ? spanishLabelForSlot(appointmentSlot(existing)) || spokenAppointment(existing, timezone)
      : spokenAppointment(existing, timezone) || "your scheduled time";
    return {
      booked: true,
      alreadyBooked: true,
      say: es
        ? `Sí, su cita sigue confirmada para ${whenSpoken}. ¿Hay algo más en lo que pueda ayudarle?`
        : `Yes, you're still confirmed for ${whenSpoken}. Anything else I can help with?`,
      memory,
      stage: "booked",
    };
  }

  if (!inBooking && stage !== "booked") {
    const held = await heldVisit(leadId, call.id);
    if (held) {
      return {
        booked: true,
        alreadyBooked: true,
        say: es
          ? `Sí, tenemos anotada su visita para ${slotSay(held, "es")} y nuestro equipo le llamará. ¿Hay algo más en lo que pueda ayudarle?`
          : `Yes, our team has your visit for ${held.label} and will call you. Anything else I can help with?`,
        memory,
        stage: "booked",
      };
    }
  }

  const { changed, slotRaw } = collectBookingInfo(memory, text, timezone, hours);
  const collectedNew =
    changed.name || changed.phone || changed.slot || changed.day || changed.confirm;

  if (changed.name) await saveLeadName(lead, memory.name);
  if (changed.nameCorrected && memory.name) {
    ctx.ack = nameAckLine(memory.name, text, lang);
    ctx.name = memory.name;
    ctx.es = es;
  }

  if (slotRaw && !slotRaw.withinHours) {
    memory.asked.slot = true;
    const { describeHours } = require("./dealerHours");
    return {
      booked: false,
      say: es
        ? `${slotSay(slotRaw, "es")} estamos cerrados; nuestro horario es ${describeHours(hours, "es")}. ¿Qué otra hora le funciona?`
        : `${slotRaw.label} is outside our hours (${describeHours(hours)}). What other time works?`,
      memory,
      stage: "collecting",
    };
  }

  if (memory.slot && (await Appointment.slotTaken(dealer.id, memory.slot.date, memory.slot.time))) {
    const takenLabel = slotSay(memory.slot, lang);
    const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    memory.dayWord = dayNames[new Date(`${memory.slot.date}T12:00:00Z`).getUTCDay()] || "";
    memory.slot = null;
    memory.asked.slot = true;
    return {
      booked: false,
      say: es
        ? `${takenLabel} ya está ocupada. ¿Qué otra hora le funciona?`
        : `${takenLabel} is already taken. What other time works?`,
      memory,
      stage: "collecting",
    };
  }

  // Gate 1: day/time
  if (!memory.slot) {
    if (visitTimeAsk) {
      const { describeHours, dayWindow, clockLabel, DAY_EN, DAY_ES } = require("./dealerHours");
      memory.asked.slot = true;
      const openSlots = await listOpenSlots(dealer.id, timezone, 8, hours);
      const plain = (d) => String(d).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const word = plain(memory.dayWord || "");
      const todayName = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "long" }).format(new Date());
      const todayIdx = DAY_EN.indexOf(todayName);
      let dayIdx = -1;
      if (word === "today" || word === "hoy") dayIdx = todayIdx;
      else if (word === "tomorrow" || word === "manana") dayIdx = (todayIdx + 1) % 7;
      else if (word) dayIdx = [...DAY_EN, ...DAY_ES].map(plain).indexOf(word) % 7;
      if (word && dayIdx < 0) dayIdx = -1;
      const win = dayIdx >= 0 ? dayWindow(hours, dayIdx) : null;
      if (win) {
        return {
          booked: false,
          say: es
            ? `${dayPhrase(memory.dayWord, "es").replace(/^./, (c) => c.toUpperCase())} abrimos de ${clockLabel(win.open, "es")} a ${clockLabel(win.close, "es")}. ¿A qué hora le funciona?`
            : `${dayPhrase(memory.dayWord).replace(/^./, (c) => c.toUpperCase())} we're open ${clockLabel(win.open)} to ${clockLabel(win.close)}. What time works?`,
          memory,
          stage: "collecting",
        };
      }
      const hoursText = describeHours(hours, lang);
      const slot = openSlots[0];
      const offer = slot
        ? es ? ` Tengo libre ${slotSay(slot, "es")}.` : ` One open time is ${slot.label}.`
        : es ? " ¿Qué día y hora le funciona?" : " What day and time works for you?";
      const full = `${es ? `Nuestro horario es ${hoursText}.` : `Our hours are ${hoursText}.`}${offer}`;
      return {
        booked: false,
        say: full.split(/\s+/).length <= 45 ? full : (slot ? `${offer.trim()} ${es ? "¿Qué día y hora le funciona?" : "What day and time works for you?"}` : full),
        memory,
        stage: "collecting",
      };
    }
    if (memory.asked.slot && !collectedNew) {
      return { booked: false, say: null, memory, stage: "collecting" };
    }
    memory.asked.slot = true;
    if (memory.dayWord) {
      return {
        booked: false,
        say: es
          ? `¿A qué hora le funciona ${dayPhrase(memory.dayWord, "es")}?`
          : `What time works ${dayPhrase(memory.dayWord)}?`,
        memory,
        stage: "collecting",
      };
    }
    const openSlots = await listOpenSlots(dealer.id, timezone, 3, hours);
    const hint = openSlots[0]?.label
      ? es
        ? ` Tengo libre ${slotSay(openSlots[0], "es")}.`
        : ` One open time is ${openSlots[0].label}.`
      : "";
    const thanks = memory.name
      ? es
        ? `Gracias, ${nameWords(memory.name)[0]}. `
        : `Thanks, ${nameWords(memory.name)[0]}. `
      : "";
    return {
      booked: false,
      say: es
        ? `${thanks}¿Qué día y hora le funciona?${hint}`
        : `${thanks}What day and time works for you?${hint}`,
      memory,
      stage: "collecting",
    };
  }

  if (visitTimeAsk && !changed.slot) {
    const { describeHours } = require("./dealerHours");
    return {
      booked: false,
      say: es
        ? `Nuestro horario es ${describeHours(hours, "es")}. Tengo anotado ${slotSay(memory.slot, "es")}.`
        : `Our hours are ${describeHours(hours)}. I have ${memory.slot.label} noted for you.`,
      memory,
      stage: "collecting",
    };
  }

  // Gate 2: full name stated on this call
  const words = nameWords(memory.name).length;
  if (words === 0) {
    if (memory.asked.name && !collectedNew) {
      return { booked: false, say: null, memory, stage: "collecting" };
    }
    memory.asked.name = true;
    return {
      booked: false,
      say: es
        ? `Perfecto, ${slotSay(memory.slot, "es")}. ¿Cuál es su nombre completo?`
        : `Perfect, ${memory.slot.label}. What's your full name?`,
      memory,
      stage: "collecting",
    };
  }
  if (words === 1 && !memory.asked.lastName) {
    memory.asked.lastName = true;
    memory.awaiting = "lastName";
    return {
      booked: false,
      say: es
        ? `Gracias, ${memory.name}. ¿Y su apellido?`
        : `Thanks, ${memory.name}. And your last name?`,
      memory,
      stage: "collecting",
    };
  }
  if (words === 1 && memory.awaiting === "lastName" && !changed.name) {
    // Last name asked once and not given — accept the single name.
    memory.awaiting = null;
  }

  // Gate 3: a phone number to confirm
  if (!memory.phone) {
    if (memory.asked.phone && !collectedNew) {
      return { booked: false, say: null, memory, stage: "collecting" };
    }
    memory.asked.phone = true;
    return {
      booked: false,
      say: es
        ? "¿Cuál es el mejor número para localizarle?"
        : "What's the best phone number to reach you on?",
      memory,
      stage: "collecting",
    };
  }

  // Gate 4: phone number read back and confirmed
  if (!memory.phoneConfirmed) {
    if (changed.phone && !changed.confirm) {
      // Caller gave/corrected a number this turn — read that number back.
      memory.awaiting = "phoneConfirm";
      memory.asked.phoneConfirm = true;
      memory.phoneConfirmAsks += 1;
      return { booked: false, say: phoneReadbackLine(memory, lang), memory, stage: "collecting" };
    }
    if (changed.confirmNo) {
      memory.asked.phone = true;
      return {
        booked: false,
        say: es
          ? "Sin problema. ¿Cuál es el mejor número para localizarle?"
          : "No problem. What's the best number to reach you on?",
        memory,
        stage: "collecting",
      };
    }
    if (memory.awaiting === "phoneConfirm") {
      if (collectedNew) {
        memory.phoneConfirmAsks += 1;
        return { booked: false, say: phoneReadbackLine(memory, lang), memory, stage: "collecting" };
      }
      if (memory.phoneConfirmAsks >= 3) {
        return { booked: false, say: null, memory, stage: "collecting" };
      }
      memory.phoneConfirmAsks += 1;
      return { booked: false, say: phoneReadbackLine(memory, lang), memory, stage: "collecting" };
    }
    memory.awaiting = "phoneConfirm";
    memory.asked.phoneConfirm = true;
    memory.phoneConfirmAsks += 1;
    return { booked: false, say: phoneReadbackLine(memory, lang), memory, stage: "collecting" };
  }

  const hostId = await findHost(dealer.id, lead?.salespersonId);
  if (!hostId) {
    await Lead.updateSalesFacts(leadId, {
      status: "APPOINTMENT",
      timeline: `${memory.slot.date} ${memory.slot.time}`,
    });
    memory.bookingConfirmed = true;
    memory.outcome = "held_pending_host";
    return {
      booked: true,
      say: es
        ? "Perfecto, le pasé esa hora a nuestro equipo y le llamarán en breve para confirmarla. ¡Gracias por llamar!"
        : "I've passed that time to our team, and they'll call you shortly to confirm it. Thanks for calling!",
      memory,
      stage: "booked",
    };
  }

  await Appointment.create({
    leadId,
    salespersonId: hostId,
    dealershipId: dealer.id,
    customerName: memory.name || lead?.customerName || lead?.customerPhone || "Voice caller",
    vehicle: lead?.vehicle || "",
    appointmentType: "Test Drive",
    date: memory.slot.date,
    time: memory.slot.time,
    timezone,
    notes: "Booked by phone",
    status: "SCHEDULED",
  });
  await Lead.updateSalesFacts(leadId, {
    status: "APPOINTMENT",
    timeline: `${memory.slot.date} ${memory.slot.time}`,
  });
  try {
    const { recordAppointmentOutcome } = require("./brain/outcomeFeedbackService");
    await recordAppointmentOutcome({
      dealershipId: dealer.id,
      leadId,
      buyerPath: lead?.buyerTier || "REGULAR",
      notes: `phone appointment ${memory.slot.date} ${memory.slot.time}`,
    });
  } catch (err) {
    console.error("[VOICE] appointment outcome log failed:", err.message);
  }

  memory.bookingConfirmed = true;
  memory.outcome = "booked_no_transfer";
  const first = nameWords(memory.name)[0] || "";
  const who = first ? `, ${first}` : "";
  return {
    booked: true,
    say: es
      ? `¡Listo${who}! Quedó agendada su cita para ${slotSay(memory.slot, "es")}. Le esperamos. Adiós.`
      : `You're all set for ${memory.slot.label}${who}! See you then.`,
    memory,
    stage: "booked",
  };
}

const PROPOSAL_RE =
  /\b(how about|would|does|do you want|want to|can you|could you|works? for you|come in|stop by|swing by|visit|test drive|see you)\b|(?:^|[^\p{L}])(le funciona|le queda|le parece|qu[eé] tal|quiere venir|puede venir|podr[ií]a venir|venga|pasar(?:se)?|visitarnos|prueba de manejo|manejarl[ao])(?=$|[^\p{L}])/iu;
const HOURS_TALK_RE =
  /\b(open|close[sd]?|hours)\b|(?:^|[^\p{L}])(abrimos|abren|cerramos|cierran|abiertos?|cerrados?|horario)(?=$|[^\p{L}])/iu;

/** A time the AI itself proposed ("How about tomorrow at 10 AM for a test drive?"). */
function proposedSlot(reply, timezone, hours = null) {
  const src = String(reply || "");
  if (!DAY_WORD_RE.test(src) || !PROPOSAL_RE.test(src) || HOURS_TALK_RE.test(src)) return null;
  const slot = extractRequestedSlot(src, timezone, hours);
  return slot && slot.withinHours ? slot : null;
}

function anySlotIn(reply, timezone, hours = null) {
  const slot = extractRequestedSlot(String(reply || ""), timezone, hours);
  return slot && slot.withinHours && DAY_WORD_RE.test(String(reply || "")) ? slot : null;
}

const VISIT_INVITE_RE =
  /\b(set up|book|schedule|come (?:in|by|see|take|check|over|down)|stop by|swing by|drop by|visit|test drive|quick spin|take a look|see it in person)\b|(?:^|[^\p{L}])(agendar|venir|visitar(?:nos)?|pasar(?:se)?|prueba de manejo|manejarl[ao]|programar)(?=$|[^\p{L}])/iu;

/** A caller who already has an upcoming visit is reminded of it instead of being invited to book again. */
async function remindBookedCaller(call, reply, timezone, hours, es) {
  const sentences = String(reply || "").trim().split(/(?<=[.!?])\s+/).filter(Boolean);
  const last = sentences[sentences.length - 1] || "";
  const invites = /\?$/.test(last) && (VISIT_INVITE_RE.test(last) || proposedSlot(last, timezone, hours));
  if (!invites || /\b(your (?:appointment|visit)|su (?:cita|visita)|reschedul|reprogramar)\b/i.test(last)) return "";

  const { spokenAppointment } = require("./brain/voicePromptLayer");
  const existing = await Appointment.findByLead(call.lead_id);
  let when = "";
  if (existing) {
    const spoken = spokenAppointment(existing, timezone);
    const slot = appointmentSlot(existing);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
    if (spoken === "None" || (slot.date && slot.date < today)) return "";
    when = es ? spanishLabelForSlot(slot) || spoken : spoken;
  } else {
    const held = await heldVisit(call.lead_id, call.id);
    if (!held) return "";
    when = slotSay(held, es ? "es" : "en");
  }
  const reminder = es ? `Nos vemos en su cita ${when}.` : `We'll see you ${when}.`;
  return [...sentences.slice(0, -1), reminder].join(" ");
}

/**
 * Runs on every Brain voice reply.
 * - Reply claims "you're booked" but no appointment exists → replace it with the
 *   next booking question (day/time → full name → phone read-back).
 * - Reply proposes a time → remember it as an offer (stage "offered") so a
 *   "Sounds great" next turn enters the booking flow instead of the Brain.
 * Returns { say, memory, stage } or null (reply unchanged, offer cleared).
 */
async function guardVoiceReply(dealer, call, reply) {
  if (!dealer?.id || !call?.lead_id) return null;
  const timezone = dealer.timezone || "America/New_York";
  const hours = hoursFromDealer(dealer);
  const lang = await detectAndSaveLeadLanguage(call.lead_id, "");
  const es = lang === "es";
  const memory = parseBookingMemory(call.booking_memory, call.from_number || "");

  if (claimsBooked(reply) && !(await Appointment.findByLead(call.lead_id))) {
    if (String(call.booking_stage || "") === "booked") {
      return {
        say: es ? "¿En qué más le ayudo?" : "What else can I help with?",
        memory,
        stage: "booked",
        blocked: true,
      };
    }
    const slot = anySlotIn(reply, timezone, hours);
    if (slot) memory.slot = { date: slot.date, time: slot.time, label: slot.label, labelEs: slot.labelEs };
    if (!memory.slot) {
      memory.asked.slot = true;
      return {
        say: es
          ? "Antes de confirmar, ¿qué día y hora le viene mejor?"
          : "Before I lock that in, what day and time works best for you?",
        memory,
        stage: "collecting",
        blocked: true,
      };
    }
    const next = await maybeBookVoiceAppointment(
      dealer,
      { ...call, booking_stage: "collecting", booking_memory: JSON.stringify(memory) },
      ""
    );
    if (next?.say) return { ...next, blocked: true };
    return {
      say: es
        ? `Antes de confirmar ${slotSay(memory.slot, "es")}, ¿cuál es su nombre completo?`
        : `Before I lock in ${memory.slot.label}, what's your full name?`,
      memory,
      stage: "collecting",
      blocked: true,
    };
  }

  const stage = String(call.booking_stage || "");
  if (stage !== "collecting") {
    const reminded = await remindBookedCaller(call, reply, timezone, hours, es);
    if (reminded) return { say: reminded, memory, stage: "booked", blocked: false };
  }
  if (stage === "booked") return null;
  const offer = proposedSlot(reply, timezone, hours);
  if (offer && String(call.booking_stage || "") !== "collecting") {
    memory.slot = { date: offer.date, time: offer.time, label: offer.label, labelEs: offer.labelEs };
    return { say: reply, memory, stage: "offered", blocked: false };
  }
  if (String(call.booking_stage || "") === "offered") {
    return { say: reply, memory, stage: null, blocked: false };
  }
  return null;
}

module.exports = {
  wantsAppointment,
  asksVisitTime,
  maybeBookVoiceAppointment,
  guardVoiceReply,
  proposedSlot,
  emptyBookingMemory,
  parseBookingMemory,
  collectBookingInfo,
  extractSpokenName,
  extractSpokenPhone,
  formatSpokenPhone,
  isRealName,
};
