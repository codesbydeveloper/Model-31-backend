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

// Explicit request for Spanish
const EXPLICIT_ES_RE =
  /(?:^|[^\p{L}])(español|espanol|in spanish|speak spanish|hablas?\s+español|hablas?\s+espanol|en\s+español|en\s+espanol)(?=$|[^\p{L}])/iu;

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
  if (detectSpanish(text)) {
    if (leadId) await setLeadLanguage(leadId, "es");
    return "es";
  }
  return getLeadLanguage(leadId);
}

function spanishCallerTag(lead) {
  const lang = normalizeLanguage(lead?.preferredLanguage || lead?.preferred_language);
  return lang === "es" ? "[SPANISH CALLER] " : "";
}

module.exports = {
  normalizeLanguage,
  detectSpanish,
  getLeadLanguage,
  setLeadLanguage,
  detectAndSaveLeadLanguage,
  spanishCallerTag,
};
