/**
 * STEP 3: inject ONLY stage-specific behavioral tactics (not all 6).
 */
const { HERE_ARRIVAL_BRAIN_RULE, HERE_ARRIVAL_LOCK_TEXT } = require("../hereArrivalLock");

const BEHAVIORAL_TACTICS = {
  TONY_ROBBINS_MIRRORING: {
    name: "Tony Robbins Rapport Mirroring & Value Framing",
    instruction:
      "Match the buyer's exact texting length, pacing, punctuation, and energy. If they send 5 words, reply in 1 short sentence. Identify their core emotional driver (safety, reliability, status, savings) and frame vehicle benefits around that value.",
  },
  CHRIS_VOSS_EMPATHY: {
    name: "Chris Voss Tactical Empathy",
    instruction:
      "Disarm buyer skepticism using labeling ('It sounds like you want to avoid surprise fees...') and accusation audits. For cold or hesitant leads, use low-friction 'No'-oriented questions ('Have you completely given up on finding an SUV, or are you still looking?').",
  },
  SANDLER_NEGATIVE_REVERSE: {
    name: "Sandler Low-Pressure Qualification",
    instruction:
      "Never chase or sound needy. Use negative reverse selling to lower defenses ('No pressure at all—are you mostly just browsing right now, or looking to switch cars soon?').",
  },
  BJ_FOGG_TINY_HABITS: {
    name: "BJ Fogg Friction Reduction",
    instruction:
      "Make replying effortless by ending turns with simple binary or single-tap A/B choices (e.g., 'Would morning or afternoon work better?' or 'Reply A for photos, B for payment options').",
  },
  CIALDINI_SOCIAL_PROOF: {
    name: "Cialdini Social Proof",
    instruction:
      "When discussing popular models or trims, naturally mention authentic local demand (e.g., 'That trim has been our most requested model this month') without fabricating fake urgency.",
  },
  KAHNEMAN_PEAK_END: {
    name: "Kahneman Peak-End Handoff",
    instruction:
      "End every confirmed appointment or handoff on a high, frictionless note. " +
      HERE_ARRIVAL_BRAIN_RULE +
      ` Exact HERE line to include: "${HERE_ARRIVAL_LOCK_TEXT}"`,
  },
  HERE_ARRIVAL_LOCK: {
    name: "HERE No-Renegotiation Lock",
    instruction: HERE_ARRIVAL_BRAIN_RULE,
  },
};

function buildBehavioralSalesDirective({
  stage = "discovery",
  lastBuyerMessage = "",
  isPopularVehicle = false,
} = {}) {
  const activeTactics = [
    BEHAVIORAL_TACTICS.TONY_ROBBINS_MIRRORING,
    BEHAVIORAL_TACTICS.BJ_FOGG_TINY_HABITS,
  ];

  if (stage === "cold_reengagement") {
    activeTactics.push(BEHAVIORAL_TACTICS.CHRIS_VOSS_EMPATHY);
    activeTactics.push(BEHAVIORAL_TACTICS.SANDLER_NEGATIVE_REVERSE);
  } else if (stage === "price_objection") {
    activeTactics.push(BEHAVIORAL_TACTICS.CHRIS_VOSS_EMPATHY);
    activeTactics.push(BEHAVIORAL_TACTICS.SANDLER_NEGATIVE_REVERSE);
  } else if (stage === "closing_handoff") {
    activeTactics.push(BEHAVIORAL_TACTICS.KAHNEMAN_PEAK_END);
    activeTactics.push(BEHAVIORAL_TACTICS.HERE_ARRIVAL_LOCK);
  } else {
    activeTactics.push(BEHAVIORAL_TACTICS.SANDLER_NEGATIVE_REVERSE);
  }

  if (isPopularVehicle && stage !== "closing_handoff") {
    activeTactics.push(BEHAVIORAL_TACTICS.CIALDINI_SOCIAL_PROOF);
  }

  const wordCount = String(lastBuyerMessage || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

  let lengthConstraint = "Keep reply concise (2-3 short SMS sentences max).";
  if (wordCount > 0 && wordCount <= 6) {
    lengthConstraint =
      "Buyer sent a very short text. Reply in 1 brief, casual sentence (under 15 words).";
  } else if (wordCount > 25) {
    lengthConstraint =
      "Buyer wrote a detailed message. Match their depth with a thorough, helpful 3-4 sentence reply.";
  }

  const promptBlock = [
    "### BEHAVIORAL SALES & PERSUASION RULES",
    `LENGTH & PACING RULE: ${lengthConstraint}`,
    ...activeTactics.map((t, idx) => `${idx + 1}. [${t.name}]: ${t.instruction}`),
  ].join("\n");

  return {
    stage,
    wordCount,
    activeTactics: activeTactics.map((t) => t.name),
    lengthConstraint,
    promptBlock,
  };
}

module.exports = {
  BEHAVIORAL_TACTICS,
  buildBehavioralSalesDirective,
};
