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
 * True when the message is clearly Spanish (or asks for Spanish).
 * Single ambiguous words like "no", "si", "auto", "ok" return false.
 */
function detectSpanish(text) {
  const src = String(text || "").trim();
  if (!src) return false;
  if (EXPLICIT_ES_RE.test(src)) return true;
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
 * Detect Spanish from an incoming SMS, email, or voice turn and persist on the lead.
 * Returns the lead's effective language ("en" | "es").
 */
async function detectAndSaveLeadLanguage(leadId, text) {
  if (detectSpanish(text) || isSpanishLanguageRequest(text)) {
    if (leadId) await setLeadLanguage(leadId, "es");
    return "es";
  }
  return getLeadLanguage(leadId);
}

/**
 * True when the caller is asking to talk in Spanish
 * ("Hola, ¿hablas español?", "Do you speak Spanish?", "someone who speaks Spanish").
 * Those turns must switch the AI to Spanish — never ring a person.
 */
function isSpanishLanguageRequest(text) {
  const src = String(text || "").trim();
  if (!src) return false;
  if (!/(español|espanol|spanish)/iu.test(src)) return false;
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
  isSpanishLanguageRequest,
  offersSpanishSpeaker,
  getLeadLanguage,
  setLeadLanguage,
  detectAndSaveLeadLanguage,
  spanishCallerTag,
};
