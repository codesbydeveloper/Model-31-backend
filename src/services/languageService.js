/**
 * Shared language memory (en / es) across SMS, email, and Voice.
 * Stored in MySQL on leads.preferred_language (no Redis).
 * Uses Unicode-safe boundaries (never JS \b on accented letters) and
 * never switches on single ambiguous words like "no", "si", or "auto".
 */
const pool = require("../config/database");

function normalizeLanguage(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v === "es" || v.startsWith("es-") || v === "spanish" || v === "español" || v === "espanol") {
    return "es";
  }
  return "en";
}

// Explicit request for Spanish (the AI must speak it — never transfer)
const EXPLICIT_ES_RE =
  /(?:^|[^\p{L}])(español|espanol|in spanish|speak(?:s|ing)?\s+spanish|spanish\s+speaker|hablas?\s+español|hablas?\s+espanol|en\s+español|en\s+espanol|idioma\s+espa[nñ]ol)(?=$|[^\p{L}])/iu;

/** Filler around "I want Spanish" — leftover after this means they also asked something else. */
const SPANISH_REQUEST_FILLER_RE =
  /(?:^|[^\p{L}])(hola|buenas|buenos\s+d[ií]as|oye|por\s+favor|please|do|does|did|you|i|we|me|my|can|could|would|will|want|need|like|get|give|put|connect|transfer|talk|speak|speaks|speaking|habla|hablas|hablan|speaker|someone|somebody|person|human|agent|who|that|in|en|with|a|an|the|to|for|of|and|or|idioma|language|bilingual|interpreter|salesperson|sales|rep|live|ahora|mismo|español|espanol|spanish)(?=$|[^\p{L}])/giu;

// Unambiguous Spanish words / Cuban & LatAm car-buying terms (1 hit is enough)
const STRONG_ES_RE =
  /(?:^|[^\p{L}])(hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|gracias|por\s+favor|quiero|busco|necesito|tienen|tengo|estoy|est[aá]n|cu[aá]nto|cu[aá]l|d[oó]nde|c[oó]mo|precio|disponible|carro|carros|troca|trocas|guagua|guaguas|camioneta|millaje|millas|enganche|financiamiento|mensualidad|cita|mañana|manana|hoy|vendedor|hablar|probar|manejar|cambi[eé]|opini[oó]n|adem[aá]s|claro|dale|bueno|perfecto|entonces|quisiera|puedo|podr[ií]a|usted|ustedes|aqu[ií]|all[ií]|d[ií]game|oye|mira|hermano|amigo|asere|ch[eé]vere)(?=$|[^\p{L}])/iu;

// Accented Spanish characters (¿ ¡ ñ á é í ó ú) combined with any Spanish cue
const SPANISH_PUNCT_RE = /[¿¡ñÑ]/;

/**
 * Language names, including how es-US speech recognition mishears "English"
 * ("inglés", "ingles", "inglish", "énglish").
 */
const EN_NAME_RE = /(?:^|[^\p{L}])(english|engl[ií]sh|[eé]nglish|inglish|ingl[eé]s|ingl[eé]sh)(?=$|[^\p{L}])/giu;
const ES_NAME_RE = /(?:^|[^\p{L}])(spanish|espa[nñ]ol)(?=$|[^\p{L}])/giu;

/** "I don't speak Spanish", "no hablo inglés", "not English" — negation right before the language name. */
const NEGATION_BEFORE_RE =
  /(?:^|[^\p{L}])(no|not|don'?t|do\s+not|doesn'?t|can'?t|cannot|never|nunca|tampoco)(?:\s+[\p{L}']+){0,2}\s*$/iu;

function languageMentions(src, re) {
  const found = { said: false, negated: false };
  re.lastIndex = 0;
  let match;
  while ((match = re.exec(src)) !== null) {
    const start = match.index + match[0].indexOf(match[1]);
    const before = src.slice(Math.max(0, start - 30), start);
    if (NEGATION_BEFORE_RE.test(before)) found.negated = true;
    else found.said = true;
  }
  return found;
}

/**
 * Explicit language request on this turn, both ways.
 * Returns "en" | "es" | null (null = no clear request, keep current language).
 */
function detectLanguageRequest(text) {
  const src = String(text || "").trim();
  if (!src) return null;
  const en = languageMentions(src, EN_NAME_RE);
  const es = languageMentions(src, ES_NAME_RE);
  if (en.said && !es.said) return "en";
  if (es.said && !en.said) return "es";
  if (!en.said && !es.said) {
    if (es.negated && !en.negated) return "en";
    if (en.negated && !es.negated) return "es";
  }
  return null;
}

const ENGLISH_REQUEST_FILLER_RE =
  /(?:^|[^\p{L}])(hola|oye|por\s+favor|please|ok|okay|sure|yes|s[ií]|let'?s|lets|now|only|instead|switch|change|go|continue|do|does|you|i|we|me|can|could|would|will|want|need|prefer|like|talk|speak|speaking|habla|hablas|hablan|hablar|hablemos|hable|podemos|puede|en|in|to|the|a|and|or|mejor|ahora|language|idioma|english|engl[ií]sh|[eé]nglish|inglish|ingl[eé]s|ingl[eé]sh)(?=$|[^\p{L}])/giu;

/** True when the turn is only a request to switch to English (nothing else to answer). */
function isEnglishLanguageRequest(text) {
  const src = String(text || "").replace(/[’‘]/g, "'").trim();
  if (!src || detectLanguageRequest(src) !== "en") return false;
  const rest = src.replace(ENGLISH_REQUEST_FILLER_RE, " ").replace(/[^\p{L}\p{N}]+/gu, "");
  return rest.length === 0;
}

/** Common English words that rarely appear in Spanish speech (names and car models don't count). */
const EN_FUNCTION_WORDS = new Set([
  "i", "i'm", "im", "you", "you're", "the", "is", "are", "was", "what", "how", "can", "could",
  "would", "do", "does", "did", "have", "has", "want", "need", "looking", "about", "for", "with",
  "this", "that", "it", "it's", "my", "your", "please", "thanks", "thank", "today", "tomorrow",
  "there", "here", "when", "where", "much", "will", "we", "they", "and", "but", "name", "just",
]);

/** True when a turn is clearly written/spoken in English (3+ English function words, no Spanish cues). */
function isClearlyEnglish(text) {
  const src = String(text || "").trim();
  if (!src || detectSpanish(src)) return false;
  const tokens = src.toLowerCase().match(/[a-z']+/g) || [];
  if (tokens.length < 3) return false;
  const hits = tokens.filter((t) => EN_FUNCTION_WORDS.has(t)).length;
  return hits >= 3 && hits / tokens.length >= 0.4;
}

/**
 * True when the message is clearly Spanish (or asks for Spanish).
 * Single ambiguous words like "no", "si", "auto", "ok" return false.
 * A request for English ("¿Habla inglés?", "I don't speak Spanish") is never Spanish.
 */
/** English words that never occur in Spanish speech (used to spot "You bet, sí señor, that's my cell"). */
const EN_ONLY_WORDS = new Set([
  ...EN_FUNCTION_WORDS, "that's", "i'll", "i've", "don't", "can't", "won't", "let's", "of", "on", "at",
  "to", "in", "bet", "cell", "number", "yeah", "yes", "okay", "see", "put", "down", "be", "get", "give",
]);
EN_ONLY_WORDS.delete("me");

const ES_WORDS = new Set([
  "el", "la", "los", "las", "un", "una", "unos", "unas", "de", "del", "que", "en", "es", "y", "por",
  "para", "con", "sí", "si", "señor", "señora", "mi", "su", "yo", "usted", "me", "te", "lo", "le", "se",
  "al", "pero", "muy", "más", "mas", "este", "esta", "eso", "esa", "hay", "ya", "bien", "qué", "que",
  "cómo", "cuándo", "dónde", "tiene", "tienen", "quiero", "tengo", "puedo", "gracias", "hola", "oye",
  "dale", "claro", "bueno", "mira", "pues", "ahora", "nada", "todo", "también", "porque", "está", "estoy",
]);

/**
 * A short Spanish phrase inside an English sentence ("You bet, sí señor, that's my cell number")
 * is still an English turn: English-only words outnumber the Spanish ones.
 */
function isMostlyEnglish(src) {
  const tokens = String(src || "").toLowerCase().replace(/[’‘]/g, "'").match(/[\p{L}']+/gu) || [];
  const en = tokens.filter((t) => EN_ONLY_WORDS.has(t)).length;
  const es = tokens.filter((t) => ES_WORDS.has(t) || STRONG_ES_RE.test(` ${t} `)).length;
  return en >= 3 && en > es;
}

function detectSpanish(text) {
  const src = String(text || "").trim();
  if (!src) return false;
  const request = detectLanguageRequest(src);
  if (request === "en") return false;
  if (request === "es") return true;
  if (EXPLICIT_ES_RE.test(src)) return true;
  if (isMostlyEnglish(src)) return false;
  if (SPANISH_PUNCT_RE.test(src) && src.length >= 4) return true;
  if (STRONG_ES_RE.test(src)) return true;
  return false;
}

async function getLeadLanguage(leadId) {
  if (!leadId) return "en";
  try {
    const [rows] = await pool.query(
      `SELECT preferred_language FROM leads WHERE id = ? LIMIT 1`,
      [leadId]
    );
    return normalizeLanguage(rows[0]?.preferred_language);
  } catch {
    return "en";
  }
}

async function setLeadLanguage(leadId, lang) {
  if (!leadId) return "en";
  const clean = normalizeLanguage(lang);
  try {
    await pool.query(
      `UPDATE leads SET preferred_language = ? WHERE id = ?`,
      [clean, leadId]
    );
  } catch (err) {
    console.error("[LANG] setLeadLanguage failed:", err.message);
  }
  return clean;
}

/**
 * Detect the language of an incoming SMS, email, or voice turn and persist it on the lead.
 * Works both ways: an explicit request wins ("let's speak English" / "en español"),
 * then Spanish cues, then a clearly-English turn switches a saved "es" back to "en".
 * The saved language is only a starting hint — it never locks the buyer in.
 * Returns the lead's effective language ("en" | "es").
 */
async function detectAndSaveLeadLanguage(leadId, text) {
  const request = detectLanguageRequest(text);
  if (request) {
    if (leadId) await setLeadLanguage(leadId, request);
    return request;
  }
  if (detectSpanish(text) || isSpanishLanguageRequest(text)) {
    if (leadId) await setLeadLanguage(leadId, "es");
    return "es";
  }
  const saved = await getLeadLanguage(leadId);
  if (saved === "es" && isClearlyEnglish(text)) {
    if (leadId) await setLeadLanguage(leadId, "en");
    return "en";
  }
  return saved;
}

/**
 * True when the caller is asking to talk in Spanish
 * ("Hola, ¿hablas español?", "Do you speak Spanish?", "someone who speaks Spanish").
 * Those turns must switch the AI to Spanish — never ring a person.
 */
function isSpanishLanguageRequest(text) {
  const src = String(text || "").replace(/[’‘]/g, "'").trim();
  if (!src) return false;
  if (detectLanguageRequest(src) !== "es") return false;
  const rest = src.replace(SPANISH_REQUEST_FILLER_RE, " ").replace(/[^\p{L}\p{N}]+/gu, "");
  return rest.length === 0;
}

function offersSpanishSpeaker(text) {
  return /spanish[- ]speaking|speaks?\s+spanish|quien\s+hable\s+espa[nñ]ol|alguien\s+que\s+hable/iu.test(
    String(text || "")
  ) && /connect|transfer|someone|somebody|person|agent|salesperson|vendedor|humano/iu.test(String(text || ""));
}

function spanishCallerTag(lead) {
  const lang = normalizeLanguage(lead?.preferredLanguage || lead?.preferred_language);
  return lang === "es" ? "[SPANISH CALLER] " : "";
}

module.exports = {
  normalizeLanguage,
  detectSpanish,
  detectLanguageRequest,
  isEnglishLanguageRequest,
  isClearlyEnglish,
  isSpanishLanguageRequest,
  offersSpanishSpeaker,
  getLeadLanguage,
  setLeadLanguage,
  detectAndSaveLeadLanguage,
  spanishCallerTag,
};
