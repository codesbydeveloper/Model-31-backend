/**
 * 31-Day Voice Learner (adapted to Model 31 on Namecheap — MySQL + in-memory cache, no Redis).
 *
 * - run31DayVoiceCalibration(): every 31 days (or on demand with { force: true }), reviews
 *   the last 31 days of conversations per active dealership (sold & booked leads first),
 *   asks gpt-4o-mini to extract up to 3 clean 3-line Buyer/AI spoken exchanges (or "SKIP"),
 *   scrubs names, phone numbers, and prices, and saves them to golden_conversation_examples.
 * - getCachedVoiceGoldenExamples(dealershipId): instant in-memory read for live calls
 *   (loads from MySQL once on cache miss — zero DB queries mid-call).
 * - getCachedCarrierSpeechHints(dealershipId): instant in-memory read of inventory
 *   makes/models/trims + local terms for Twilio / Telnyx / Plivo <Gather hints="...">.
 */
const pool = require("../../config/database");
const {
  scrubSnippet,
  buildCarrierSpeechHints,
  checkGoldenGuard,
  isLeadFlagged,
  isTestLead,
  loadDealerInventoryPrices,
} = require("./voiceSelfImprover");
const { loadExamplesWithGlobal, isGlobalDealer } = require("./globalGoldenExamples");
const { normalizeLanguage } = require("../languageService");

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const GRADER_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const THIRTY_ONE_DAYS_MS = 31 * 24 * 60 * 60 * 1000;

const goldenCache = new Map();
const hintsCache = new Map();
let lastRunAtMs = 0;

function formatGoldenBlock(snippets = []) {
  if (!snippets.length) return "";
  return (
    "\n### REAL WINNING DEALERSHIP EXAMPLES (UPDATED EVERY 31 DAYS)\n" +
    snippets.map((text, i) => `Example ${i + 1}:\n${text}`).join("\n\n") +
    "\n"
  );
}

/** Remove prices, phones, emails, VINs, stock #s, and the buyer's name before saving. */
function scrubExchange(text = "", customerName = "") {
  let clean = scrubSnippet(text);
  const nameParts = String(customerName || "")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 && /^[a-zA-Z]+$/.test(w));
  for (const part of nameParts) {
    const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    clean = clean.replace(new RegExp(`\\b${escaped}\\b`, "gi"), "[NAME]");
  }
  return clean.trim();
}

/** Clear cached examples + speech hints for one dealer (or all dealers if omitted or global). */
function invalidateDealerVoiceCache(dealershipId = null) {
  if (isGlobalDealer(dealershipId)) {
    goldenCache.clear();
  } else if (dealershipId) {
    goldenCache.delete(String(dealershipId));
    hintsCache.delete(String(dealershipId));
  } else {
    goldenCache.clear();
    hintsCache.clear();
  }
}

/**
 * Load top 3 winning examples for a dealer from MySQL.
 * If the `approved` column exists, only approved examples are returned.
 */
async function loadGoldenExamplesFromDb(dealershipId, language = "en") {
  if (!dealershipId) return "";
  try {
    return formatGoldenBlock(await loadExamplesWithGlobal(dealershipId, "voice", language));
  } catch (err) {
    // Fallback before the `approved` column migration is applied.
    if (err?.code === "ER_BAD_FIELD_ERROR") {
      try {
        const [rows] = await pool.query(
          `SELECT snippet_text
           FROM golden_conversation_examples
           WHERE dealership_id = ?
             AND (channel = 'voice' OR verified_sold = 1)
           ORDER BY verified_sold DESC, quality_score DESC, created_at DESC
           LIMIT 3`,
          [dealershipId]
        );
        return formatGoldenBlock((rows || []).map((r) => r.snippet_text).filter(Boolean));
      } catch {
        return "";
      }
    }
    return "";
  }
}

/** Instant in-memory read of a dealer's golden examples. Both languages load once, so a mid-call switch needs no query. */
async function getCachedVoiceGoldenExamples(dealershipId, language = "en") {
  if (!dealershipId) return "";
  const key = String(dealershipId);
  const lang = normalizeLanguage(language);
  if (!goldenCache.has(key)) {
    const [en, es] = await Promise.all([loadGoldenExamplesFromDb(key, "en"), loadGoldenExamplesFromDb(key, "es")]);
    goldenCache.set(key, { en, es });
  }
  return goldenCache.get(key)[lang];
}

/** Instant in-memory read of a dealer's Twilio/Telnyx/Plivo speech hints. */
async function getCachedCarrierSpeechHints(dealershipId) {
  if (!dealershipId) return buildCarrierSpeechHints(null);
  const key = String(dealershipId);
  if (hintsCache.has(key)) return hintsCache.get(key);
  const hints = await buildCarrierSpeechHints(key);
  hintsCache.set(key, hints);
  return hints;
}

const LAST_RUN_STATE_KEY = "voice_31day_last_run_at";

async function loadLastRunAtMs() {
  if (lastRunAtMs) return lastRunAtMs;
  try {
    const [rows] = await pool.query(
      `SELECT state_value FROM voice_learner_state WHERE state_key = ? LIMIT 1`,
      [LAST_RUN_STATE_KEY]
    );
    const val = Number(rows?.[0]?.state_value || 0);
    if (Number.isFinite(val) && val > 0) lastRunAtMs = val;
  } catch {
    /* table may not exist yet */
  }
  return lastRunAtMs;
}

async function saveLastRunAtMs(ms) {
  lastRunAtMs = ms;
  try {
    await pool.query(
      `INSERT INTO voice_learner_state (state_key, state_value)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)`,
      [LAST_RUN_STATE_KEY, String(ms)]
    );
  } catch {
    /* fallback to in-memory only */
  }
}

async function getLastCalibrationRunAt() {
  const ms = await loadLastRunAtMs();
  return ms ? new Date(ms).toISOString() : null;
}

async function isDueFor31DayCalibration(nowMs = Date.now()) {
  const ms = await loadLastRunAtMs();
  if (!ms) return true;
  return nowMs - ms >= THIRTY_ONE_DAYS_MS;
}

/**
 * Ask gpt-4o-mini to extract the cleanest 3-line Buyer/AI spoken exchange, or reply SKIP.
 */
async function extractCleanSpokenExchange(chatTranscript) {
  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey || !chatTranscript) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(OPENAI_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: GRADER_MODEL,
        temperature: 0.1,
        max_tokens: 300,
        messages: [
          {
            role: "system",
            content:
              "Extract the cleanest 3-line Buyer/AI exchange from this dealership conversation " +
              "(remove any customer names, phone numbers, and dollar prices) ONLY if the AI " +
              "answered directly in short, natural spoken sentences without repeating prices or " +
              "reading stock numbers/disclaimers. Otherwise reply with the single word SKIP.",
          },
          { role: "user", content: chatTranscript },
        ],
      }),
    });

    if (!res.ok) return null;
    const data = await res.json();
    const snippet = String(data?.choices?.[0]?.message?.content || "").trim();
    if (!snippet || /^SKIP\b/i.test(snippet)) return null;
    return snippet;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function saveGoldenCandidate({ dealershipId, leadId, snippet, isSold }) {
  const [existing] = await pool.query(
    `SELECT id FROM golden_conversation_examples
     WHERE dealership_id = ? AND lead_id = ? AND channel = 'voice'
     LIMIT 1`,
    [dealershipId, leadId]
  );
  if (existing && existing.length > 0) return false;

  await pool.query(
    `INSERT INTO golden_conversation_examples
       (dealership_id, lead_id, channel, intent_tag, snippet_text, quality_score, verified_sold)
     VALUES (?, ?, 'voice', 'general', ?, 9, ?)`,
    [dealershipId, leadId, snippet, isSold ? 1 : 0]
  );
  return true;
}

/**
 * 31-day calibration job: for each active dealership, inspects up to 25 recent leads
 * from the last 31 days (sold first, then booked appointments, then most recent),
 * extracts up to 3 clean spoken exchanges via gpt-4o-mini, scrubs PII + prices,
 * saves to golden_conversation_examples, and refreshes the in-memory cache.
 */
async function run31DayVoiceCalibration({ force = false, dealershipId = null } = {}) {
  if (!force && !(await isDueFor31DayCalibration())) {
    return { skipped: true, reason: "less_than_31_days_elapsed", lastRunAt: await getLastCalibrationRunAt() };
  }

  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) {
    console.warn("[voice31DayLearner] Missing OPENAI_API_KEY; skipping calibration");
    return { skipped: true, reason: "missing_api_key" };
  }

  const [dealers] = dealershipId
    ? await pool.query(`SELECT id FROM dealerships WHERE id = ? LIMIT 1`, [dealershipId])
    : await pool.query(
        `SELECT id FROM dealerships WHERE status IN ('Live', 'Demo') AND archived_at IS NULL`
      );

  let dealersUpdated = 0;
  let examplesSaved = 0;

  for (const { id: dealerId } of dealers || []) {
    const [leads] = await pool.query(
      `SELECT l.id AS lead_id, l.status, l.customer_name,
              EXISTS(SELECT 1 FROM appointments a WHERE a.lead_id = l.id) AS has_appt
       FROM leads l
       JOIN conversation_messages m ON l.id = m.lead_id
       WHERE l.dealership_id = ?
         AND m.created_at >= DATE_SUB(NOW(), INTERVAL 31 DAY)
       GROUP BY l.id, l.status, l.customer_name
       HAVING COUNT(m.id) >= 4
       ORDER BY (l.status = 'CLOSED') DESC,
                (l.status = 'APPOINTMENT' OR has_appt = 1) DESC,
                MAX(m.created_at) DESC
       LIMIT 25`,
      [dealerId]
    );

    let savedForDealer = 0;
    const inventoryPrices = await loadDealerInventoryPrices(dealerId);

    for (const lead of leads || []) {
      if (savedForDealer >= 3) break;

      if (await isTestLead(lead.lead_id)) continue;
      if (await isLeadFlagged(dealerId, lead.lead_id)) continue;

      const [msgs] = await pool.query(
        `SELECT sender_type, message
         FROM conversation_messages
         WHERE lead_id = ?
         ORDER BY created_at ASC
         LIMIT 10`,
        [lead.lead_id]
      );
      if (!msgs || !msgs.length) continue;

      const aiText = msgs
        .filter((m) => m.sender_type !== "CUSTOMER")
        .map((m) => m.message || "")
        .join("\n");
      const guard = checkGoldenGuard({ aiText, inventoryPrices });
      if (!guard.allowed) {
        console.log(`[voice31DayLearner] Skipped lead=${lead.lead_id}: ${guard.blockReason}`);
        continue;
      }

      const transcript = msgs
        .map((m) => `${m.sender_type === "CUSTOMER" ? "Buyer" : "AI"}: ${m.message}`)
        .join("\n");

      const rawSnippet = await extractCleanSpokenExchange(transcript);
      if (!rawSnippet) continue;

      const snippetGuard = checkGoldenGuard({ aiText: rawSnippet, inventoryPrices });
      if (!snippetGuard.allowed) {
        console.log(`[voice31DayLearner] Skipped snippet for lead=${lead.lead_id}: ${snippetGuard.blockReason}`);
        continue;
      }

      const scrubbed = scrubExchange(rawSnippet, lead.customer_name);
      if (!scrubbed) continue;

      const inserted = await saveGoldenCandidate({
        dealershipId: dealerId,
        leadId: lead.lead_id,
        snippet: scrubbed,
        isSold: String(lead.status || "").toUpperCase() === "CLOSED",
      });
      if (inserted) {
        savedForDealer += 1;
        examplesSaved += 1;
      }
    }

    if (savedForDealer > 0) {
      dealersUpdated += 1;
    }
    invalidateDealerVoiceCache(dealerId);
  }

  await saveLastRunAtMs(Date.now());
  return {
    skipped: false,
    dealersEvaluated: (dealers || []).length,
    dealersUpdated,
    examplesSaved,
    lastRunAt: await getLastCalibrationRunAt(),
  };
}

module.exports = {
  THIRTY_ONE_DAYS_MS,
  scrubExchange,
  invalidateDealerVoiceCache,
  getCachedVoiceGoldenExamples,
  getCachedCarrierSpeechHints,
  getLastCalibrationRunAt,
  isDueFor31DayCalibration,
  extractCleanSpokenExchange,
  run31DayVoiceCalibration,
};
