/**
 * STEP 2 pillar 1: ADVOCATE buyer detection & scoring.
 * Threshold 0.62 → lock forever (never auto-downgrade).
 * Manual REGULAR/ADVOCATE switch remains as backup via Lead.setBuyerTier.
 * STEP 10: scoring uses dealer tally weights (trade_in / appointment / financing / otd_ask).
 */
const {
  BASE_WEIGHTS,
  detectSignals,
  withoutNegatedTradeIn,
} = require("./feedbackLearner");

const ADVOCATE_CONFIDENCE_THRESHOLD = 0.62;

const STRONG_SIGNALS = [
  /\b(delivered|delivrd|delivery)\b/i,
  /\b(caredge|car\s*edge|my\s+negotiator|broker|advocate|concierge)\b/i,
  /\b(out[\s-]?the[\s-]?door|otd|firm\s+(price|number|otd))\b/i,
  /\b(i\s+already\s+have\s+(a\s+)?(quote|number|otd)|competitive\s+(quote|otd|number))\b/i,
  /\b(no\s+(games|hassle|negotiation)|one[\s-]?price|transparent\s+pricing)\b/i,
  /\b(what'?s\s+your\s+best|bottom\s+line|lowest\s+you\s+can\s+go)\b/i,
];

const MEDIUM_SIGNALS = [
  /\b(invoice|holdback|rate\s+markup|dealer\s+cost)\b/i,
  /\b(i\s+know\s+the\s+market|i'?ve\s+done\s+my\s+research|i'?ve\s+been\s+shopping)\b/i,
  /\b(ready\s+to\s+buy|ready\s+to\s+move\s+forward|want\s+to\s+close|let'?s\s+do\s+this)\b/i,
  /\b(trade[\s-]?in|what\s+can\s+you\s+give\s+me\s+for)\b/i,
];

// The floor (best OTD) is only ever quoted to a buyer who asked for it or works through a broker.
const BEST_PRICE_ASK_RE =
  /(out[\s-]?the[\s-]?door|\botd\b|bottom[\s-]?line|best (?:price|number|deal|you can do|you can go)|lowest (?:price|number|you can (?:go|do))|how low can you go|firm (?:price|number|otd)|final price|caredge|car\s+edge|broker|my\s+negotiator|advocate|concierge|precio final|mejor precio|precio m[aá]s bajo|lo m[aá]s (?:bajo|que puede bajar)|lo menos que|[uú]ltimo precio|cu[aá]nto es lo menos)/i;

function asksForBestPrice(text) {
  return BEST_PRICE_ASK_RE.test(String(text || ""));
}

function normalizeBuyerPath(value) {
  const raw = String(value || "")
    .trim()
    .toUpperCase();
  if (raw === "ADVOCATE" || raw === "ADV") return "ADVOCATE";
  return "REGULAR";
}

/**
 * @param {object} context
 * @param {string} context.lastUserMessage
 * @param {Array<{role?: string, content?: string}>} [context.conversationHistory]
 * @param {string} [context.buyerPath] existing locked path
 * @param {object} [context.weights] STEP 10 dealer tally weights
 * @param {object} [context.lead] optional lead fields for signal detection
 */
function classifyBuyer(context = {}) {
  const existing = normalizeBuyerPath(context.buyerPath || context.buyer_path);
  if (existing === "ADVOCATE") {
    return {
      buyerPath: "ADVOCATE",
      confidence: 1,
      matchedSignals: ["previously_locked"],
      tallySignals: [],
      locked: true,
      threshold: ADVOCATE_CONFIDENCE_THRESHOLD,
    };
  }

  const message = String(context.lastUserMessage || "").trim();
  const history = Array.isArray(context.conversationHistory)
    ? context.conversationHistory
    : [];
  const buyerCorpus = [
    ...history.filter((m) => m.role === "user").map((m) => m.content || ""),
    message,
  ]
    .join(" ")
    .trim();

  const lead = context.lead || {};
  const weights = { ...BASE_WEIGHTS, ...(context.weights || {}) };

  const tallySignals = detectSignals({
    text: buyerCorpus,
    tradeIn: lead.tradeIn || lead.trade_in || "",
    financing: lead.financing || "",
    status: lead.status || "",
    buyerPath: existing,
    appointmentBooked: Boolean(lead.appointmentBooked),
  });

  // Weight-based score (STEP 10) — sum matched weights / 100, capped at 1
  let score = 0;
  for (const sig of tallySignals) {
    score += (Number(weights[sig]) || BASE_WEIGHTS[sig] || 0) / 100;
  }

  // Legacy regex boost so pre-tally advocate language still locks
  const matched = [...tallySignals];
  for (const pat of STRONG_SIGNALS) {
    if (pat.test(buyerCorpus)) {
      matched.push(pat.source);
      score += 0.42;
    }
  }
  const mediumCorpus = withoutNegatedTradeIn(buyerCorpus);
  for (const pat of MEDIUM_SIGNALS) {
    if (pat.test(mediumCorpus)) {
      matched.push(pat.source);
      score += 0.16;
    }
  }

  score = Math.min(score, 1);
  if (score >= ADVOCATE_CONFIDENCE_THRESHOLD) {
    return {
      buyerPath: "ADVOCATE",
      confidence: score,
      matchedSignals: matched,
      tallySignals,
      locked: true,
      threshold: ADVOCATE_CONFIDENCE_THRESHOLD,
      weightsUsed: weights,
    };
  }

  return {
    buyerPath: "REGULAR",
    confidence: score,
    matchedSignals: matched,
    tallySignals,
    locked: false,
    threshold: ADVOCATE_CONFIDENCE_THRESHOLD,
    weightsUsed: weights,
  };
}

module.exports = {
  ADVOCATE_CONFIDENCE_THRESHOLD,
  STRONG_SIGNALS,
  MEDIUM_SIGNALS,
  BEST_PRICE_ASK_RE,
  asksForBestPrice,
  normalizeBuyerPath,
  classifyBuyer,
};
