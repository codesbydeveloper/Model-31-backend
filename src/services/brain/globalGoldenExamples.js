/**
 * Shared golden examples for every dealership, stored under dealership_id = 'global'.
 * Language lives in intent_tag as "en:<intent>" / "es:<intent>", so no schema change is needed.
 */
const pool = require("../../config/database");
const { normalizeLanguage, detectSpanish } = require("../languageService");
const { spelledPricesToDigits } = require("../voiceSpanish");

const GLOBAL_DEALER_ID = "global";
const GLOBAL_DEALER_NAME = "Global";
const MAX_EXAMPLES = 3;
const CHANNELS = ["voice", "sms", "email"];
const SEED_STATE_KEY = "global_golden_seeded_v1";

const ex = (channel, language, intent, lines) => ({ channel, language, intent, snippet: lines.join("\n") });

// Style only: no cars, prices, times, names or dealer names that could leak into a real reply.
const SEED_EXAMPLES = [
  ex("voice", "en", "appointment_close", [
    "Buyer: Is that car still available?",
    "AI: Yes, it's here on the lot. What day and time work for you to come see it?",
    "Buyer: That works for me.",
    "AI: Perfect. What's your full name so I can lock that in?",
  ]),
  ex("voice", "en", "price_objection", [
    "Buyer: That's more than I wanted to spend.",
    "AI: I hear you. Our team can go over the numbers with you in person. When would you like to stop by?",
    "Buyer: I'll think about it.",
    "AI: No problem. Want me to hold a time so you can take it for a drive first?",
  ]),
  ex("voice", "en", "trade_in", [
    "Buyer: I have a car to trade in. What can you give me for it?",
    "AI: Our team will appraise your trade-in in person. What day works for you to bring it by?",
    "Buyer: Do you finance too?",
    "AI: We work with several lenders, so come in and we'll review your options.",
  ]),
  ex("voice", "es", "appointment_close", [
    "Buyer: ¿Todavía tienen ese carro?",
    "AI: Sí, está aquí en el lote. ¿Qué día y hora le funciona para venir a verlo?",
    "Buyer: Dale, me funciona.",
    "AI: Perfecto. ¿Me da su nombre completo para dejarlo listo?",
  ]),
  ex("voice", "es", "price_objection", [
    "Buyer: Es más de lo que quería gastar.",
    "AI: Lo entiendo. Nuestro equipo puede revisar los números con usted en persona. ¿Cuándo le gustaría pasar?",
    "Buyer: Lo voy a pensar.",
    "AI: Claro. ¿Quiere que le aparte un horario para manejarlo primero?",
  ]),
  ex("voice", "es", "trade_in", [
    "Buyer: Tengo un carro para intercambio. ¿Cuánto me dan?",
    "AI: Nuestro equipo evalúa su intercambio en persona. ¿Qué día le funciona para traerlo?",
    "Buyer: ¿También financian?",
    "AI: Trabajamos con varios prestamistas, así que venga y revisamos sus opciones.",
  ]),
  ex("sms", "en", "appointment_close", [
    "Buyer: Is this one still available?",
    "AI: Yes, it's available. Would you like to come see it?",
    "Buyer: Sure.",
    "AI: Great. What day and time work best for you?",
  ]),
  ex("sms", "en", "price_objection", [
    "Buyer: Can you do any better on the price?",
    "AI: Our team can review the numbers with you in person. Do you have a trade-in?",
    "Buyer: No trade-in.",
    "AI: Got it. What day would you like to stop by?",
  ]),
  ex("sms", "en", "trade_in", [
    "Buyer: What would you give me for my trade-in?",
    "AI: Our team will appraise your trade-in in person. Want to bring it by this week?",
    "Buyer: Maybe. What are the payments?",
    "AI: We work with several lenders, so come in and we'll review your options.",
  ]),
  ex("sms", "es", "appointment_close", [
    "Buyer: ¿Todavía está disponible?",
    "AI: Sí, está disponible. ¿Le gustaría venir a verlo?",
    "Buyer: Claro.",
    "AI: Perfecto. ¿Qué día y hora le funcionan mejor?",
  ]),
  ex("sms", "es", "price_objection", [
    "Buyer: ¿Me pueden mejorar el precio?",
    "AI: Nuestro equipo puede revisar los números con usted en persona. ¿Tiene un carro para intercambio?",
    "Buyer: No tengo.",
    "AI: Entendido. ¿Qué día le gustaría pasar?",
  ]),
  ex("sms", "es", "trade_in", [
    "Buyer: ¿Cuánto me dan por mi carro?",
    "AI: Nuestro equipo evalúa su intercambio en persona. ¿Quiere traerlo esta semana?",
    "Buyer: Tal vez. ¿Y la mensualidad?",
    "AI: Trabajamos con varios prestamistas, así que venga y revisamos sus opciones.",
  ]),
  ex("email", "en", "appointment_close", [
    "Buyer: I'm interested in the vehicle on your site. Is it still available?",
    "AI: Thank you for reaching out. Yes, the vehicle is available. What day and time would suit you for a visit?",
    "Buyer: I'd like to come in soon.",
    "AI: Wonderful. Please share your preferred day and time, and we'll arrange your visit.",
  ]),
  ex("email", "en", "price_objection", [
    "Buyer: Is there any flexibility on the price?",
    "AI: I appreciate you asking. Our team would be glad to review the numbers with you in person. Will you be trading in a vehicle?",
    "Buyer: No, I won't.",
    "AI: Thank you. Which day would be convenient for you to visit?",
  ]),
  ex("email", "en", "trade_in", [
    "Buyer: How much is my trade-in worth?",
    "AI: Our team will appraise your trade-in in person so you receive an accurate value. When would you like to bring it in?",
    "Buyer: Can you also tell me the monthly payment?",
    "AI: We work with several lenders, and our team will review your options with you when you visit.",
  ]),
  ex("email", "es", "appointment_close", [
    "Buyer: Me interesa el vehículo de su página. ¿Todavía está disponible?",
    "AI: Gracias por escribirnos. Sí, el vehículo está disponible. ¿Qué día y hora le convienen para visitarnos?",
    "Buyer: Quisiera ir pronto.",
    "AI: Con gusto. Indíquenos el día y la hora que prefiere y organizamos su visita.",
  ]),
  ex("email", "es", "price_objection", [
    "Buyer: ¿Hay flexibilidad en el precio?",
    "AI: Gracias por preguntar. Nuestro equipo con gusto revisará los números con usted en persona. ¿Va a entregar un vehículo a cambio?",
    "Buyer: No.",
    "AI: Gracias. ¿Qué día le conviene visitarnos?",
  ]),
  ex("email", "es", "trade_in", [
    "Buyer: ¿Cuánto vale mi vehículo para intercambio?",
    "AI: Nuestro equipo evaluará su intercambio en persona para darle un valor exacto. ¿Cuándo le gustaría traerlo?",
    "Buyer: ¿Me puede decir también la mensualidad?",
    "AI: Trabajamos con varios prestamistas, y nuestro equipo revisará sus opciones con usted cuando nos visite.",
  ]),
];

function isGlobalDealer(dealershipId) {
  return String(dealershipId || "").trim().toLowerCase() === GLOBAL_DEALER_ID;
}

function normalizeChannel(channel) {
  const ch = String(channel || "").trim().toLowerCase();
  return CHANNELS.includes(ch) ? ch : "";
}

function encodeIntent(language, intent = "general") {
  const base = decodeIntent(intent).intent || "general";
  return `${normalizeLanguage(language)}:${base}`.slice(0, 50);
}

function decodeIntent(tag) {
  const src = String(tag || "").trim();
  const m = src.match(/^(en|es):(.*)$/i);
  return m ? { language: m[1].toLowerCase(), intent: m[2] || "general" } : { language: "", intent: src || "general" };
}

/** Language of a stored example: its tag when present, otherwise what the text is written in. */
function exampleLanguage(row) {
  const tagged = decodeIntent(row?.intent_tag).language;
  if (tagged) return tagged;
  const body = String(row?.snippet_text || "").replace(/^(?:Buyer|AI|Caller|Assistant|Customer)\s*:/gim, "");
  return detectSpanish(body) ? "es" : "en";
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (s) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(s)}(?![\\p{L}\\p{N}])`, "giu");

const SPOKEN_DIGIT = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)";
const NAME_WORD = "\\p{Lu}[\\p{Ll}'’-]+";

/** Strip names, phones, prices, dealer names and other identifiers from a shared example. */
function cleanGlobalSnippet(text, { language = "en", names = [], dealerNames = [] } = {}) {
  const es = normalizeLanguage(language) === "es";
  const price = es ? "el precio indicado" : "the listed price";
  const phone = es ? "ese número" : "that number";
  const dealer = es ? "la concesionaria" : "the dealership";
  let out = spelledPricesToDigits(String(text || ""));

  out = out
    .replace(/https?:\/\/\S+|www\.\S+/gi, "")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, es ? "ese correo" : "that email")
    .replace(/(?:\+?1[-.\s]?)?\(?\b\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, phone)
    .replace(new RegExp(`\\b${SPOKEN_DIGIT}(?:[\\s,-]+${SPOKEN_DIGIT}){6,}\\b`, "gi"), phone)
    .replace(/\b(ending in|termina en|que termina en)\s+\d{3,4}\b/gi, es ? "en el identificador" : "on caller ID")
    .replace(/\$\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:k|thousand|mil)\b)?(?:\s?(?:\/\s?mo(?:nth)?\b|(?:a|per)\s+month\b|al mes\b))?/gi, price)
    .replace(/\b\d+(?:\.\d+)?\s?k\b/gi, price)
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b(?!\s*(?:miles|millas))/gi, price)
    .replace(/\b\d+(?:\.\d+)?\s?(?:dollars|bucks|d[oó]lares|grand|thousand)\b/gi, price)
    .replace(/\b\d{4,6}\b(?!\s*(?:miles|millas|[A-Z]))/g, (n) => (/^(?:19|20)\d\d$/.test(n) ? n : price))
    .replace(/\b\d+(?:\.\d+)?\s?(?:%|percent|por ciento)(?:\s+apr)?/gi, es ? "una tasa" : "a rate")
    .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, "")
    .replace(/\b(?:stock|stk)\s*#?\s*[a-z0-9-]*\d[a-z0-9-]*\b/gi, "");

  for (const d of [...dealerNames].map((n) => String(n || "").trim()).filter((n) => n.length >= 3).sort((a, b) => b.length - a.length)) {
    out = out.replace(wordRe(d), dealer);
  }
  out = out.replace(
    new RegExp(`\\b(?:${NAME_WORD}\\s+){1,3}(?:Auto Sales|Auto Group|Motors|Automotive|Car Sales|Dealership)\\b`, "gu"),
    dealer
  );

  const intro = es ? "Aquí tiene mi nombre" : "Here's my name";
  out = out
    .replace(new RegExp(`\\b(?:[Mm]y name is|[Mm]y name's|[Mm]e llamo|[Mm]i nombre es)\\s+${NAME_WORD}(?:\\s+${NAME_WORD}){0,2}`, "gu"), intro)
    .replace(new RegExp(`\\b(Hi|Hello|Hey|Thanks|Thank you|Hola|Gracias),?\\s+${NAME_WORD}(?:\\s+${NAME_WORD})?(?=[,.!?])`, "gu"), "$1");
  for (const n of names) {
    for (const part of String(n || "").trim().split(/\s+/)) {
      if (part.length >= 2 && /^[\p{L}'’-]+$/u.test(part)) out = out.replace(wordRe(part), "[NAME]");
    }
  }

  out = out
    .replace(/\[(?:PRICE|AMOUNT|COST)\]/gi, price)
    .replace(/\[(?:PHONE|NUMBER|PHONE NUMBER)\]/gi, phone)
    .replace(/\[EMAIL\]/gi, es ? "ese correo" : "that email")
    .replace(/\[(?:DEALER|DEALERSHIP|STORE)(?:[ _]NAME)?\]/gi, dealer)
    .replace(/(?:\[(?:NAME|CUSTOMER|FIRST NAME|LAST NAME|FULL NAME)\][ \t]*)+/gi, "[NAME] ")
    .replace(/(?:my name is|my name's|me llamo|mi nombre es)\s+\[NAME\]/gi, intro)
    .replace(/\b(Hi|Hello|Hey|Thanks|Thank you|Hola|Gracias)\s+\[NAME\]/gi, "$1")
    .replace(/,\s*\[NAME\]/g, "")
    .replace(/\[NAME\]\s*,\s*/g, "")
    .replace(/\[NAME\]/g, intro)
    .replace(/\[[^\[\]\n]{1,60}\]/g, "");

  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+([,.!?])/g, "$1").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 1200);
}

async function allDealerNames() {
  try {
    const [rows] = await pool.query(`SELECT name FROM dealerships`);
    // One-word dealer names ("BMW") are usually car makes or common words.
    return (rows || []).map((r) => String(r.name || "").trim()).filter((n) => /\s/.test(n));
  } catch {
    return [];
  }
}

function clearAllCaches() {
  require("./voice31DayLearner").invalidateDealerVoiceCache(GLOBAL_DEALER_ID);
}

/** Add one shared example. It is cleaned and approved right away. */
async function addGlobalExample({ channel, language, intent = "general", snippet, qualityScore = 9, names = [], dealerNames = [] } = {}) {
  const ch = normalizeChannel(channel);
  if (!ch) {
    const err = new Error("channel must be voice, sms or email");
    err.status = 400;
    throw err;
  }
  const lang = language ? normalizeLanguage(language) : exampleLanguage({ snippet_text: snippet });
  const clean = cleanGlobalSnippet(snippet, { language: lang, names, dealerNames: [...dealerNames, ...(await allDealerNames())] });
  if (!clean) {
    const err = new Error("snippet is required");
    err.status = 400;
    throw err;
  }
  const tag = encodeIntent(lang, intent);
  const score = Math.min(10, Math.max(1, Number(qualityScore) || 9));
  const [res] = await pool.query(
    `INSERT INTO golden_conversation_examples
       (dealership_id, lead_id, channel, intent_tag, snippet_text, quality_score, verified_sold, approved)
     VALUES (?, NULL, ?, ?, ?, ?, 0, 1)`,
    [GLOBAL_DEALER_ID, ch, tag, clean, score]
  );
  clearAllCaches();
  return {
    id: res.insertId,
    dealershipId: GLOBAL_DEALER_ID,
    dealershipName: GLOBAL_DEALER_NAME,
    channel: ch,
    language: lang,
    intentTag: decodeIntent(tag).intent,
    snippetText: clean,
    qualityScore: score,
    approved: 1,
  };
}

let seedPromise = null;

/** Insert the starter set once. Examples a Super Admin later removes stay removed. */
function ensureGlobalExamples() {
  if (!seedPromise) {
    seedPromise = (async () => {
      const [state] = await pool.query(`SELECT state_value FROM voice_learner_state WHERE state_key = ? LIMIT 1`, [SEED_STATE_KEY]);
      if (state.length) return 0;
      const [existing] = await pool.query(
        `SELECT channel, intent_tag FROM golden_conversation_examples WHERE dealership_id = ?`,
        [GLOBAL_DEALER_ID]
      );
      const have = new Set(existing.map((r) => `${r.channel}|${r.intent_tag}`));
      const dealerNames = await allDealerNames();
      let added = 0;
      for (const e of SEED_EXAMPLES) {
        const tag = encodeIntent(e.language, e.intent);
        if (have.has(`${e.channel}|${tag}`)) continue;
        await pool.query(
          `INSERT INTO golden_conversation_examples
             (dealership_id, lead_id, channel, intent_tag, snippet_text, quality_score, verified_sold, approved)
           VALUES (?, NULL, ?, ?, ?, 9, 0, 1)`,
          [GLOBAL_DEALER_ID, e.channel, tag, cleanGlobalSnippet(e.snippet, { language: e.language, dealerNames })]
        );
        added += 1;
      }
      await pool.query(
        `INSERT INTO voice_learner_state (state_key, state_value) VALUES (?, '1')
         ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)`,
        [SEED_STATE_KEY]
      );
      if (added) clearAllCaches();
      return added;
    })().catch((err) => {
      seedPromise = null;
      console.error("[GOLDEN] global examples seed failed:", err.message);
      return 0;
    });
  }
  return seedPromise;
}

/** The dealer's own approved examples in this language first, then global ones up to 3. */
async function loadExamplesWithGlobal(dealershipId, channel, language = "en") {
  const ch = normalizeChannel(channel) || String(channel || "voice").toLowerCase();
  const lang = normalizeLanguage(language);
  await ensureGlobalExamples();
  const [own] = isGlobalDealer(dealershipId)
    ? [[]]
    : await pool.query(
        `SELECT snippet_text, intent_tag
         FROM golden_conversation_examples
         WHERE dealership_id = ?
           AND approved = 1
           AND (channel = ? OR verified_sold = 1)
         ORDER BY verified_sold DESC, quality_score DESC, created_at DESC
         LIMIT 30`,
        [dealershipId, ch]
      );
  const picked = (own || []).filter((r) => r.snippet_text && exampleLanguage(r) === lang).slice(0, MAX_EXAMPLES);
  if (picked.length < MAX_EXAMPLES && normalizeChannel(ch)) {
    const [shared] = await pool.query(
      `SELECT snippet_text, intent_tag
       FROM golden_conversation_examples
       WHERE dealership_id = ?
         AND approved = 1
         AND channel = ?
       ORDER BY verified_sold DESC, quality_score DESC, created_at DESC, id ASC
       LIMIT 50`,
      [GLOBAL_DEALER_ID, ch]
    );
    const seen = new Set(picked.map((r) => r.snippet_text));
    for (const r of shared || []) {
      if (picked.length >= MAX_EXAMPLES) break;
      if (!r.snippet_text || seen.has(r.snippet_text) || exampleLanguage(r) !== lang) continue;
      seen.add(r.snippet_text);
      picked.push(r);
    }
  }
  const { dropUnknownNames } = require("../voiceReplyPolish");
  return picked.map((r) => String(r.snippet_text).split("\n").map((line) => dropUnknownNames(line, [])).join("\n"));
}

module.exports = {
  GLOBAL_DEALER_ID,
  GLOBAL_DEALER_NAME,
  MAX_EXAMPLES,
  isGlobalDealer,
  encodeIntent,
  decodeIntent,
  exampleLanguage,
  cleanGlobalSnippet,
  addGlobalExample,
  ensureGlobalExamples,
  loadExamplesWithGlobal,
};
