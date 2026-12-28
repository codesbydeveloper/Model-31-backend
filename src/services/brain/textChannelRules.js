/**
 * Step 3: Protected SMS & Email channel rules.
 * Used ONLY when channel !== "voice" (i.e. "sms" or "email").
 * Keeps the exact opposite formatting rules from Voice:
 *  - Stock # + condition + written disclaimer on prices
 *  - "reply HERE" check-in instruction on appointments
 *  - "Reply STOP to opt out." on old-lead / re-engagement messages
 *  - Regular buyer -> asking price only; Advocate -> authorized OTD floor allowed
 */

const { normalizeBuyerPath } = require("./buyerClassifier");

function inferVehicleCondition(vehicle = {}) {
  const explicit = String(vehicle.condition || vehicle.vehicleCondition || "").trim();
  if (explicit) return explicit;
  const miles = Number(vehicle.mileage);
  if (Number.isFinite(miles) && miles >= 0 && miles <= 500) {
    return "New";
  }
  return "Pre-Owned";
}

function buildTextChannelPrompt({
  channel = "sms",
  isReengagement = false,
  buyerPath = "REGULAR",
  dealershipName = "",
} = {}) {
  const ch = String(channel || "sms").toLowerCase();
  const isEmail = ch === "email";
  const isAdvocate = normalizeBuyerPath(buyerPath) === "ADVOCATE";

  const lines = [
    isEmail
      ? "EMAIL MODE: Write a clear, professional, plain-text dealership email reply. Do not mention AI."
      : "SMS MODE: Write a natural, concise plain-text SMS reply. Do not mention AI.",
    ...(isEmail
      ? []
      : [
          "- KEEP SMS SHORT: 1-2 short sentences and one question at a time. Your own words must stay under 220 characters (the Stock #, disclaimer and STOP line are added after you, and the whole text must fit in 320 characters). No lists, no greetings padding, no repeating what they said.",
        ]),
    "TEXT CHANNEL RULES (STRICT — DO NOT APPLY VOICE-ONLY STRIPPING):",
    "- VEHICLE DETAILS: Whenever you reference a matched vehicle, include its Stock # and condition (e.g., 'Stock #C5076 · Pre-Owned' or 'Stock #N102 · New').",
    "- PRICE DISCLAIMER: Whenever you quote a vehicle price, include the written disclaimer: 'Excludes tax, tag, title, and dealer fees.'",
    isAdvocate
      ? "- PRICING (ADVOCATE): You MAY quote the Best OTD price from MATCHED INVENTORY. Call it \"our best out-the-door price\". Never say floor, floor price, authorized, minimum, MAP, invoice, or dealer cost to the buyer. Never quote below the Never-below number and never invent a price."
      : "- PRICING (REGULAR BUYER): Quote the ASKING PRICE ONLY. Never quote OTD, invoice, holdback, dealer cost, or any number below asking.",
    "- APPOINTMENTS: Whenever you confirm or book an appointment time, include: \"When you pull into the lot, reply HERE and we'll have it pulled up for you.\"",
    "- VEHICLE FACTS: Only state facts that are in MATCHED INVENTORY (year, make, model, trim, color, miles, price, stock #). Never claim a warranty, owner count, accident history, Carfax or title status, or certification, and never call a Pre-Owned car new or brand-new. If asked and it is not in the data, say our team will confirm it.",
    "- VEHICLE SPECS: Never describe towing capacity, packages, features, MPG, horsepower, engine, equipment or warranty unless MATCHED INVENTORY lists it. If asked, say \"Our team will confirm that.\" (in Spanish: \"Nuestro equipo le confirma eso.\").",
    "- FINANCING & TRADE-IN: Never state a monthly payment or APR; say we work with several lenders and invite them in. Never state a dollar amount for a trade-in, payoff or negative equity.",
    "- DOUBLE QUESTIONS: If the customer asks two questions in one message, answer both briefly.",
    "- NO PLACEHOLDERS: Never write template text in square brackets like [Your Name], [Name], or [Dealership]. Use real names only.",
  ];
  if (isEmail) {
    const team = String(dealershipName || "").trim();
    lines.push(
      `- EMAIL SIGN-OFF: End with "Best regards," and on the next line "${team ? `The ${team} Team` : "Our Sales Team"}". Never sign with a person's name or a placeholder.`
    );
  }

  if (isReengagement) {
    lines.push(
      "- OLD-LEAD OPT-OUT: Because this is an old-lead re-engagement message, end the message with: 'Reply STOP to opt out.'"
    );
  }

  return lines.join("\n");
}

module.exports = {
  inferVehicleCondition,
  buildTextChannelPrompt,
};
