/**
 * Step 7: Self-Learning Engine for Voice, SMS, and Email.
 * - Post-call / post-chat AI judge -> saves scrubbed 9-10/10 winners to golden_conversation_examples
 *   and flags bad loops / early hangups to flagged_call_reviews
 * - Live prompt injector -> fetches top 3 approved local examples before every reply
 * - $31 Sold-car promotion -> promotes that lead's winning snippet to verified_sold = 1
 * - Carrier speech hints -> feeds live inventory makes/models/trims + local terms to Twilio/Telnyx Gather
 */
const pool = require("../../config/database");
const {
  extractQuotedPrices,
  quotesTradeInValue,
} = require("../model31ComplianceGuard");
const { loadExamplesWithGlobal } = require("./globalGoldenExamples");

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const GRADER_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";

const DEFAULT_CARRIER_HINTS = [
  "OTD",
  "XLT",
  "XLE",
  "Silverado",
  "Camry",
  "Civic",
  "F-150",
  "Palmetto",
  "Doral",
  "Kendall",
  "Hialeah",
  "Dale",
];

/**
 * Remove prices and personal info (phones, emails, VINs, stock #s) before saving
 * any winning snippet into golden_conversation_examples.
 */
function scrubSnippet(text = "") {
  return String(text || "")
    .replace(/\$\s?\d[\d,]*(?:\.\d{1,2})?\s?(?:k|K)?\b/g, "[PRICE]")
    .replace(/\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "[PHONE]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL]")
    .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, "[VIN]")
    .replace(/\b(?:stock|stk)\s*#?\s*[a-z0-9-]+\b/gi, "[STOCK]")
    .replace(/\s+\n/g, "\n")
    .trim();
}

/**
 * 1. CARRIER SPEECH HINTS (Twilio / Telnyx <Gather hints="...">)
 * Pulls live makes, models, and trims from merchandising_vehicles + local terms.
 */
async function buildCarrierSpeechHints(dealershipId) {
  const terms = new Set(DEFAULT_CARRIER_HINTS);
  if (dealershipId) {
    try {
      const [rows] = await pool.query(
        `SELECT DISTINCT make, model, trim
         FROM merchandising_vehicles
         WHERE dealership_id = ? AND status = 'LIVE'
         LIMIT 35`,
        [dealershipId]
      );
      for (const r of rows || []) {
        if (r.make) terms.add(String(r.make).trim());
        if (r.model) terms.add(String(r.model).trim());
        if (r.trim) terms.add(String(r.trim).trim());
      }
    } catch {
      /* fallback to defaults */
    }
  }
  return Array.from(terms).filter(Boolean).slice(0, 60).join(", ");
}

/**
 * 2. LIVE PROMPT INJECTOR (Used by Voice, SMS, and Email)
 * Fetches top 3 approved winning examples for this dealership, filled up from the global set.
 */
async function fetchTopGoldenExamples(dealershipId, channel = "voice", language = "en") {
  if (!dealershipId) return "";
  try {
    const snippets = await loadExamplesWithGlobal(dealershipId, String(channel || "voice").toLowerCase(), language);
    if (!snippets.length) return "";
    const blocks = snippets.map((s, i) => `Example ${i + 1}:\n${s}`).join("\n\n");
    return `\n### REAL WINNING DEALERSHIP EXAMPLES (LEARNED FROM TOP CALLS & CLOSED SALES)\n${blocks}\n`;
  } catch {
    return "";
  }
}

/**
 * Golden example guard: blocks any example that has a failure tag or a made-up price
 * (a quoted trade-in value, or a vehicle sale price that does not match live inventory).
 */
function checkGoldenGuard({
  failureReason = "NONE",
  flaggedInDb = false,
  aiText = "",
  inventoryPrices = null,
} = {}) {
  const reason = String(failureReason || "NONE").trim().toUpperCase();
  if (reason && reason !== "NONE") {
    return { allowed: false, blockReason: `FAILURE_TAG:${reason}` };
  }
  if (flaggedInDb) {
    return { allowed: false, blockReason: "FLAGGED_CALL_REVIEW" };
  }
  const src = String(aiText || "");
  if (src && quotesTradeInValue(src)) {
    return { allowed: false, blockReason: "MADE_UP_TRADE_IN_PRICE" };
  }
  if (src && Array.isArray(inventoryPrices) && inventoryPrices.length > 0) {
    const quoted = extractQuotedPrices(src);
    for (const q of quoted) {
      if (q.amount < 1000) continue;
      const matches = inventoryPrices.some((p) => Math.abs(p - q.amount) <= 1);
      if (!matches) {
        return { allowed: false, blockReason: `MADE_UP_PRICE:${q.amount}` };
      }
    }
  }
  return { allowed: true, blockReason: null };
}

/** Simulator and webhook-test calls (vsim_ / whsim_ ids, 555 test numbers) never become golden examples. */
const TEST_CALL_ID_RE = /^(?:vsim_|vsmsim_|whsim_|vload_|SIM_)/i;
const TEST_PHONE_RE = /^\+1(?:(?:305|786|954)555\d{4}|30555[67]\d{4}|55501\d{5})$/;

async function isTestLead(leadId, callId = "") {
  if (TEST_CALL_ID_RE.test(String(callId || ""))) return true;
  if (!leadId) return false;
  if (String(leadId).startsWith("lead_sim_")) return true;
  try {
    const [rows] = await pool.query(
      `SELECT l.customer_phone,
              EXISTS(SELECT 1 FROM voice_calls v WHERE v.lead_id = l.id
                     AND (v.id LIKE 'vsim\\_%' OR v.id LIKE 'vsmsim\\_%' OR v.id LIKE 'whsim\\_%' OR v.id LIKE 'vload\\_%' OR v.id LIKE 'SIM\\_%')) AS test_call
       FROM leads l WHERE l.id = ? LIMIT 1`,
      [leadId]
    );
    const row = rows[0];
    // A lead that no longer exists (e.g. a cleaned-up test call) is never learned from.
    if (!row) return true;
    return Boolean(Number(row.test_call) || TEST_PHONE_RE.test(String(row.customer_phone || "")));
  } catch {
    return false;
  }
}

async function isLeadFlagged(dealershipId, leadId) {
  if (!dealershipId || !leadId) return false;
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM flagged_call_reviews WHERE dealership_id = ? AND lead_id = ? LIMIT 1`,
      [dealershipId, leadId]
    );
    return Boolean(rows && rows.length > 0);
  } catch {
    return false;
  }
}

async function loadDealerInventoryPrices(dealershipId) {
  if (!dealershipId) return [];
  try {
    const [rows] = await pool.query(
      `SELECT price, min_price FROM merchandising_vehicles
       WHERE dealership_id = ? AND status = 'LIVE'`,
      [dealershipId]
    );
    const prices = [];
    for (const r of rows || []) {
      const p = Number(r.price);
      const m = Number(r.min_price);
      if (Number.isFinite(p) && p > 0) prices.push(p);
      if (Number.isFinite(m) && m > 0) prices.push(m);
    }
    return prices;
  } catch {
    return [];
  }
}

/**
 * 3. AUTOMATED POST-CALL / POST-CHAT AI JUDGE
 * Grades a finished call/chat, saves scrubbed 9-10/10 winners (or booked appointments)
 * to golden_conversation_examples, and flags bad ones to flagged_call_reviews.
 */
async function gradeAndLearnFromConversation({
  dealershipId,
  leadId = null,
  callId = "",
  channel = "voice",
  transcript = [],
  durationSec = 60,
  appointmentBooked = false,
  turnTimesMs = null,
} = {}) {
  if (!dealershipId || !Array.isArray(transcript) || transcript.length < 2) return null;
  if (await isTestLead(leadId, callId)) return null;
  const ch = ["voice", "sms", "email"].includes(String(channel).toLowerCase())
    ? String(channel).toLowerCase()
    : "voice";

  if (Array.isArray(turnTimesMs) && turnTimesMs.length > 0) {
    const valid = turnTimesMs.map(Number).filter((n) => Number.isFinite(n) && n >= 0);
    if (valid.length) {
      const avg = Math.round(valid.reduce((a, b) => a + b, 0) / valid.length);
      const max = Math.round(Math.max(...valid));
      console.log(`[VOICE-JUDGE] lead=${leadId || "none"} turns=${valid.length} avgTurnMs=${avg} maxTurnMs=${max}`);
    }
  }

  const formattedChat = transcript
    .slice(-12)
    .map((m) => `${m.role === "assistant" || m.senderType === "AI" ? "AI" : "Buyer"}: ${m.text || m.content || m.message || ""}`)
    .join("\n");

  if (ch === "voice" && durationSec > 0 && durationSec < 12 && transcript.length <= 2) {
    await pool.query(
      `INSERT INTO flagged_call_reviews (dealership_id, lead_id, channel, failure_reason, transcript_snippet)
       VALUES (?, ?, ?, 'EARLY_HANGUP_UNDER_12S', ?)`,
      [dealershipId, leadId || null, ch, scrubSnippet(formattedChat).slice(0, 1500)]
    );
    return { score: 3, flagged: true, reason: "EARLY_HANGUP_UNDER_12S" };
  }

  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return null;

  const judgePrompt = `You are a strict automotive BDC quality auditor. Grade this ${ch} conversation from 1 to 10.
Return ONLY valid JSON:
{
  "score": number (1-10),
  "failed": boolean,
  "failure_reason": "NONE" | "REPEATED_CAR_ON_DIRECT_QUESTION" | "EXACT_REPEAT_LOOP" | "MISSED_VEHICLE_SWITCH" | "UNNATURAL_ROBOTIC_SPEECH" | "WRONG_LANGUAGE_RESPONSE" | "MEMORY_LOCK_OVERRIDE" | "MISSED_INTENT_PIVOT" | "STALE_CONTEXT_AFTER_BARGE_IN",
  "intent_tag": "price_objection" | "appointment_close" | "spanglish_local" | "trade_in" | "general",
  "best_3_turn_snippet": "Cleanest 3-4 line Buyer/AI exchange from this chat with all personal names, phone numbers, emails, and dollar prices removed"
}
Failure reasons:
- WRONG_LANGUAGE_RESPONSE: the buyer spoke or asked for English/Spanish and the AI answered in the other language.
- MEMORY_LOCK_OVERRIDE: the buyer asked to switch language (e.g. "let's speak English", "en español") but the AI kept using the previous language.
- MISSED_INTENT_PIVOT: the buyer changed topic (different car, trade-in, appointment, financing) and the AI kept pushing the old topic.
- STALE_CONTEXT_AFTER_BARGE_IN: the buyer cut in ("wait", "just tell me...", "I know") with a new ask and the AI repeated or continued its previous line instead of answering.`;

  try {
    const res = await fetch(OPENAI_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: GRADER_MODEL,
        messages: [
          { role: "system", content: judgePrompt },
          { role: "user", content: formattedChat },
        ],
        temperature: 0.1,
        max_tokens: 260,
      }),
      signal: AbortSignal.timeout(20000),
    });

    if (!res.ok) return null;
    const data = await res.json();
    const raw = data.choices?.[0]?.message?.content || "";
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;

    const verdict = JSON.parse(match[0]);
    const score = Number(verdict.score || 5);

    if (verdict.failed || score <= 5) {
      await pool.query(
        `INSERT INTO flagged_call_reviews (dealership_id, lead_id, channel, failure_reason, transcript_snippet)
         VALUES (?, ?, ?, ?, ?)`,
        [
          dealershipId,
          leadId || null,
          ch,
          String(verdict.failure_reason || "LOW_QUALITY_SCORE").slice(0, 100),
          scrubSnippet(formattedChat).slice(0, 2000),
        ]
      );
      return { score, flagged: true, reason: verdict.failure_reason || "LOW_QUALITY_SCORE" };
    }

    if ((score >= 9 || appointmentBooked) && verdict.best_3_turn_snippet) {
      const aiLines = transcript
        .filter((m) => m.role === "assistant" || m.senderType === "AI")
        .map((m) => m.text || m.content || m.message || "")
        .join("\n");
      const [flaggedInDb, inventoryPrices] = await Promise.all([
        isLeadFlagged(dealershipId, leadId),
        loadDealerInventoryPrices(dealershipId),
      ]);
      const guard = checkGoldenGuard({
        failureReason: verdict.failure_reason,
        flaggedInDb,
        aiText: `${aiLines}\n${verdict.best_3_turn_snippet}`,
        inventoryPrices,
      });
      if (!guard.allowed) {
        console.log(`[VOICE-JUDGE] Blocked golden example for lead=${leadId || "none"}: ${guard.blockReason}`);
        return { score, flagged: false, savedGolden: false, blockedReason: guard.blockReason };
      }

      const cleanSnippet = scrubSnippet(verdict.best_3_turn_snippet).slice(0, 1200);
      await pool.query(
        `INSERT INTO golden_conversation_examples
           (dealership_id, lead_id, channel, intent_tag, snippet_text, quality_score, verified_sold)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
        [
          dealershipId,
          leadId || null,
          ch,
          String(verdict.intent_tag || "general").slice(0, 45),
          cleanSnippet,
          Math.min(10, Math.max(8, score)),
        ]
      );
      return { score, flagged: false, savedGolden: true };
    }

    return { score, flagged: false, savedGolden: false };
  } catch {
    return null;
  }
}

/**
 * 4. SOLD-CAR PROMOTION HOOK ($31 billing engine)
 * Promotes that buyer's winning snippet to verified_sold = 1, quality_score = 10.
 */
async function promoteWinningLeadConversations(dealershipId, leadId) {
  if (!dealershipId || !leadId) return { updated: 0 };
  try {
    const [res] = await pool.query(
      `UPDATE golden_conversation_examples
       SET verified_sold = 1, quality_score = 10
       WHERE dealership_id = ? AND lead_id = ?`,
      [dealershipId, leadId]
    );
    return { updated: Number(res?.affectedRows || 0) };
  } catch {
    return { updated: 0 };
  }
}

module.exports = {
  DEFAULT_CARRIER_HINTS,
  scrubSnippet,
  checkGoldenGuard,
  isLeadFlagged,
  isTestLead,
  loadDealerInventoryPrices,
  buildCarrierSpeechHints,
  fetchTopGoldenExamples,
  gradeAndLearnFromConversation,
  promoteWinningLeadConversations,
};
