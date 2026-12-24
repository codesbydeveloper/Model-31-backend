/**
 * Step 7: Self-Learning Engine for Voice, SMS, and Email.
 * - Post-call / post-chat AI judge -> saves scrubbed 9-10/10 winners to golden_conversation_examples
 *   and flags bad loops / early hangups to flagged_call_reviews
 * - Live prompt injector -> fetches top 3 approved local examples before every reply
 * - $31 Sold-car promotion -> promotes that lead's winning snippet to verified_sold = 1
 * - Carrier speech hints -> feeds live inventory makes/models/trims + local terms to Twilio/Telnyx Gather
 */
const pool = require("../../config/database");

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
 * Fetches top 3 approved winning examples for this dealership.
 */
async function fetchTopGoldenExamples(dealershipId, channel = "voice") {
  if (!dealershipId) return "";
  try {
    const [rows] = await pool.query(
      `SELECT snippet_text
       FROM golden_conversation_examples
       WHERE dealership_id = ?
         AND approved = 1
         AND (channel = ? OR verified_sold = 1)
       ORDER BY verified_sold DESC, quality_score DESC, created_at DESC
       LIMIT 3`,
      [dealershipId, String(channel || "voice").toLowerCase()]
    );
    if (!rows || rows.length === 0) return "";
    const blocks = rows.map((r, i) => `Example ${i + 1}:\n${r.snippet_text}`).join("\n\n");
    return `\n### REAL WINNING DEALERSHIP EXAMPLES (LEARNED FROM TOP CALLS & CLOSED SALES)\n${blocks}\n`;
  } catch {
    return "";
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
  channel = "voice",
  transcript = [],
  durationSec = 60,
  appointmentBooked = false,
} = {}) {
  if (!dealershipId || !Array.isArray(transcript) || transcript.length < 2) return null;
  const ch = ["voice", "sms", "email"].includes(String(channel).toLowerCase())
    ? String(channel).toLowerCase()
    : "voice";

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
  "failure_reason": "NONE" | "REPEATED_CAR_ON_DIRECT_QUESTION" | "EXACT_REPEAT_LOOP" | "MISSED_VEHICLE_SWITCH" | "UNNATURAL_ROBOTIC_SPEECH",
  "intent_tag": "price_objection" | "appointment_close" | "spanglish_local" | "trade_in" | "general",
  "best_3_turn_snippet": "Cleanest 3-4 line Buyer/AI exchange from this chat with all personal names, phone numbers, emails, and dollar prices removed"
}`;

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
  buildCarrierSpeechHints,
  fetchTopGoldenExamples,
  gradeAndLearnFromConversation,
  promoteWinningLeadConversations,
};
