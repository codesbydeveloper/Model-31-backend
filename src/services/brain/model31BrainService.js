/**
 * Model 31 Brain — STEP 1 core loop + STEP 2 four pillars.
 * 1) ADVOCATE scoring (62%+ lock forever)
 * 2) Price: REGULAR asking-only + scrub; ADVOCATE floor
 * 3) Re-engagement strategy (caller paces 2/sec + TCPA)
 * 4) buyer_path persist (outcome log hooked at sold/appointment)
 */
const pool = require("../../config/database");
const Lead = require("../../models/Lead");
const { SMS_SALES_PATH, trimToLimit } = require("../../utils/aiSalesTalk");
const { salesPromptBlock } = require("../smsSalesFlow");
const { matchInventory } = require("./inventoryMatchService");
const { detectAndSaveLeadLanguage } = require("../languageService");
const {
  SPANISH_VOICE_RULES,
  spanishVoiceFallback,
} = require("../voiceSpanish");
const { buildVoiceSystemPrompt } = require("./voicePromptLayer");
const {
  inferVehicleCondition,
  buildTextChannelPrompt,
} = require("./textChannelRules");
const { fetchTopGoldenExamples } = require("./voiceSelfImprover");
const { getCachedVoiceGoldenExamples } = require("./voice31DayLearner");
const {
  classifyBuyer,
  normalizeBuyerPath,
  asksForBestPrice,
  ADVOCATE_CONFIDENCE_THRESHOLD,
} = require("./buyerClassifier");
const { removePlaceholders } = require("../../utils/placeholderGuard");
const { loadDealerHours, describeHours } = require("../dealerHours");
const { classifyConversationStage } = require("./classifyConversationStage");
const { buildBehavioralSalesDirective } = require("./behavioralSalesEngine");
const { recordTurnOutcome } = require("./outcomeFeedbackService");
const {
  getDealerWeights,
  recordSignalTally,
} = require("./feedbackLearner");

const HISTORY_LIMIT = 10;

const BLOCKED_PRICING_WORDS = [
  "invoice",
  "holdback",
  "out-the-door",
  "out the door",
  "otd",
  "firm price",
  "dealer cost",
];

async function loadConversationHistory(leadId, limit = HISTORY_LIMIT) {
  if (!leadId) return [];
  const [rows] = await pool.query(
    `SELECT sender_type, message, created_at
     FROM conversation_messages
     WHERE lead_id = ?
     ORDER BY created_at DESC
     LIMIT ?`,
    [leadId, limit]
  );
  return rows.reverse().map((row) => ({
    role: row.sender_type === "CUSTOMER" ? "user" : "assistant",
    senderType: row.sender_type,
    content: String(row.message || ""),
    createdAt: row.created_at,
  }));
}

function formatHistoryForPrompt(history) {
  if (!history.length) return "none";
  return history
    .map((m) => `${m.role === "user" ? "Customer" : "Dealership"}: ${m.content}`)
    .join("\n");
}

function money(n) {
  const v = Number(n);
  if (!(v > 0)) return null;
  return `$${v.toLocaleString("en-US")}`;
}

function vehicleLabel(v) {
  if (!v) return "";
  return (
    v.vehicle ||
    [v.year, v.make, v.model, v.trim].filter(Boolean).join(" ").trim()
  );
}

/**
 * REGULAR → asking only (no floor/OTD in prompt).
 * ADVOCATE → asking + authorized OTD floor (min) + MAP hard floor.
 */
function formatMatchedInventory(matches, buyerPath, channel = "sms") {
  if (!matches.length) return "No matching LIVE vehicles found for this message.";
  const isAdvocate = normalizeBuyerPath(buyerPath) === "ADVOCATE";
  const isVoice = String(channel || "").toLowerCase() === "voice";

  return matches
    .map((v) => {
      const name = vehicleLabel(v) || "Vehicle";
      const bits = [name];
      if (v.color) bits.push(`color ${v.color}`);
      if (v.mileage != null && v.mileage !== "") {
        bits.push(`${Number(v.mileage).toLocaleString("en-US")} miles`);
      }
      if (!isVoice && v.stockNumber) bits.push(`Stock #${v.stockNumber}`);
      if (!isVoice) bits.push(inferVehicleCondition(v));
      if (!isVoice && v.vin) bits.push(`VIN ${v.vin}`);
      for (const [key, value] of Object.entries(v.specFacts || {})) bits.push(`${key}: ${value}`);

      const asking = Number(v.askingPrice);
      const floor = Number(v.minPrice);
      const map = Number(v.oemMapPrice);

      if (!(asking > 0)) {
        return `- ${bits.join(", ")} — price not listed — do not invent a price`;
      }

      if (!isAdvocate) {
        return (
          `- ${bits.join(", ")} — Asking price only: ${money(asking)}. ` +
          `Do NOT quote OTD, invoice, holdback, or any number below asking.`
        );
      }

      const otdFloor = floor > 0 ? floor : asking;
      const hardFloor = map > 0 ? Math.max(map, otdFloor) : otdFloor;
      return (
        `- ${bits.join(", ")} — Asking ${money(asking)} | Best OTD price ${money(hardFloor)}. ` +
        `Never quote below ${money(hardFloor)}. Say "our best out-the-door price", never "floor".`
      );
    })
    .join("\n");
}

function buildStrategy({ buyerPath, isReengagement, isServiceToSales }) {
  const baseGoal =
    "Book a firm appointment that is most likely to result in a verified sold car";

  if (isServiceToSales) {
    return {
      name: "service_to_sales_upgrade",
      goal:
        `${baseGoal}. Customer vehicle is in service — offer a friendly free trade-in appraisal ` +
        `while they wait and move interested buyers to a sales manager.`,
      tone: "friendly, helpful, low-pressure",
      rules: [
        "Mention their car is in for service",
        "Offer a free trade-in appraisal while they wait",
        "Ask them to reply YES if interested",
        "Do not hard-sell inventory unless they ask",
      ],
    };
  }

  if (isReengagement) {
    return {
      name: "silent_old_lead_reengagement",
      goal: `${baseGoal}. Wake up cold lead and drive a high-probability appointment.`,
      tone: "direct, value-first, urgent",
      rules: [
        "Get to the point fast",
        "Reference their vehicle of interest",
        "End with an appointment question",
      ],
    };
  }

  if (normalizeBuyerPath(buyerPath) === "ADVOCATE") {
    return {
      name: "advocate_transparent",
      goal: `${baseGoal}. Buyer is high-intent. Move to firm numbers and close.`,
      tone: "direct, transparent, zero fluff",
      rules: [
        "Discuss firm OTD pricing using only the Best OTD price or asking price from MATCHED INVENTORY",
        "Push for appointment",
      ],
    };
  }

  return {
    name: "regular_engagement",
    goal: `${baseGoal}. Turn conversation into a booked appointment.`,
    tone: "warm, consultative",
    rules: [
      "Never discuss invoice/OTD/holdback/dealer cost",
      "Quote asking price only",
      "Answer vehicle availability/mileage directly",
      "Focus on value and visit",
    ],
  };
}

function scrubPricingLanguage(text) {
  const raw = String(text || "").trim();
  if (!raw) return raw;
  const lower = raw.toLowerCase();
  if (BLOCKED_PRICING_WORDS.some((w) => lower.includes(w))) {
    return "I'd be happy to review the numbers with you in person. When works for a quick visit?";
  }
  return raw;
}

function buildFallbackReply({
  dealershipName,
  matches,
  matchedByToken,
  sales,
  text,
  buyerPath,
  isReengagement,
  vehicleInterest,
  channel = "sms",
  language = "en",
}) {
  const isVoice = String(channel || "").toLowerCase() === "voice";
  const isEs = language === "es";
  if (isReengagement) {
    const target =
      vehicleInterest ||
      vehicleLabel(matches[0]) ||
      "the vehicle you looked at";
    if (isVoice && isEs) {
      return `Le escribo por el ${target}. Tenemos disponibilidad. ¿Qué día le viene bien para una visita?`;
    }
    return `Hi! Checking back in regarding ${target}—we have great availability right now. What day works for a quick visit?`;
  }

  if (sales?.booked && sales?.offered) {
    if (isVoice) {
      if (isEs) return spanishVoiceFallback({ bookedLabel: sales.offered.label });
      return `You're all set for ${sales.offered.label}. We'll see you then.`;
    }
    const { appendHereArrivalLock } = require("../hereArrivalLock");
    return appendHereArrivalLock(
      `You are booked for ${sales.offered.label}. See you then.`
    );
  }
  if (sales?.readyToOffer) {
    if (isVoice && isEs) return "¿Quiere venir a visitarnos en horario de tienda?";
    return "Want to come in for a visit during store hours?";
  }

  const top = matches[0];
  const label = vehicleLabel(top);
  const isAdvocate = normalizeBuyerPath(buyerPath) === "ADVOCATE";

  if (matchedByToken && label) {
    if (isVoice) {
      const miles =
        top.mileage != null && top.mileage !== ""
          ? ` with ${Number(top.mileage).toLocaleString("en-US")} miles`
          : "";
      let priceBit = "";
      const priceNum = isAdvocate
        ? Number(top.minPrice) > 0
          ? Number(top.minPrice)
          : Number(top.askingPrice)
        : Number(top.askingPrice);
      if (isEs) {
        if (priceNum > 0) {
          priceBit = ` en ${money(priceNum)}, más impuestos y cargos del dealer`;
        }
        return spanishVoiceFallback({ label, priceBit });
      }
      if (priceNum > 0) priceBit = ` at ${money(priceNum)} plus tax and dealer fees`;
      return `Yes, we've got that ${label}${miles}${priceBit}. Want to come take a look?`;
    }
    const miles =
      top.mileage != null && top.mileage !== ""
        ? ` (${Number(top.mileage).toLocaleString("en-US")} mi)`
        : "";
    let priceBit = "";
    if (isAdvocate) {
      const floor = Number(top.minPrice) > 0 ? Number(top.minPrice) : Number(top.askingPrice);
      if (floor > 0) priceBit = ` and we can do ${money(floor)} OTD`;
    } else if (Number(top.askingPrice) > 0) {
      priceBit = ` at ${money(top.askingPrice)}`;
    }
    return `Yes — our ${label}${miles} is available${priceBit}. Want photos or a time to see it?`;
  }

  if (/accord|camry|f-?150|silverado|civic|corolla|mustang|rav4/i.test(String(text || ""))) {
    if (isVoice && isEs) return spanishVoiceFallback({ dealershipName, noExact: true });
    return `I don't see that exact unit on the live list right now at ${dealershipName}. Want me to check similar cars?`;
  }

  if (isVoice) {
    if (isEs) return spanishVoiceFallback({ dealershipName });
    return `Thanks for calling ${dealershipName}. Which car are you looking for?`;
  }
  return `Thanks for texting ${dealershipName}. Which vehicle are you asking about?`;
}

async function callLlm({
  dealershipName,
  inventoryBlock,
  historyBlock,
  sales,
  text,
  strategy,
  buyerPath,
  vehicleInterest,
  behavioralPromptBlock = "",
  channel = "sms",
  pinnedCar = "",
  isBrowseMode = false,
  language = "en",
  voicePromptBlock = "",
  goldenExamplesBlock = "",
}) {
  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) {
    return { ok: false, reason: "missing_api_key", content: "" };
  }

  const pathLabel = normalizeBuyerPath(buyerPath);
  const priceRules =
    pathLabel === "ADVOCATE"
      ? "BUYER PATH ADVOCATE: You may quote the Best OTD price from MATCHED INVENTORY as \"our best out-the-door price\". Never say floor, authorized, minimum, MAP, or invoice to the buyer. Never invent a price. "
      : "BUYER PATH REGULAR: Quote asking price only. Never say OTD, invoice, holdback, dealer cost, or firm out-the-door numbers. ";

  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-4o-mini",
        temperature: 0.4,
        max_tokens: 180,
        messages: [
          {
            role: "system",
            content:
              `You are a high-performing automotive sales consultant for ${dealershipName}. ` +
              `STRATEGY: ${strategy.name}. GOAL: ${strategy.goal}. TONE: ${strategy.tone}. ` +
              `RULES: ${strategy.rules.join("; ")}. ` +
              priceRules +
              SMS_SALES_PATH +
              " Prefer the MATCHED INVENTORY list when answering availability. " +
              (isBrowseMode && String(channel).toLowerCase() === "voice"
                ? "The caller is browsing or asked for a car we don't have. Name 2 real cars from MATCHED INVENTORY with year, make, model and asking price. "
                : "If the newest message names no car, stay on the KNOWN VEHICLE OF INTEREST. " +
                  "Never bring up a car the customer did not ask about. ") +
              (String(channel).toLowerCase() === "voice"
                ? language === "es"
                  ? "VOICE CALL MODE: You are speaking on a live phone call, not texting. " +
                    SPANISH_VOICE_RULES +
                    " NEVER say 'reply HERE', 'reply STOP', or any texting instructions. " +
                    "NEVER say the caller is booked, scheduled, or set for a visit. If they agree to a time, ask for their full name in Spanish to lock it in. " +
                    "Treat dale, claro, cómo no, de una, exacto, sí, and bueno as YES. " +
                    "Use only the matched inventory facts. Never invent a car, trim, or price. Do not mention AI. "
                  : "VOICE CALL MODE: You are speaking on a live phone call, not texting. " +
                    "If the caller asks for Spanish, reply in Spanish yourself. NEVER offer to connect them to a Spanish-speaking person, interpreter, or bilingual salesperson. " +
                    "NEVER say you cannot connect them, to leave a message, or that nobody is available. If a person does not pick up, stay on the line and book a visit. " +
                    "Reply in max 2 short sentences using natural contractions (I'm, we've, it's, don't, you're). " +
                    "NEVER say 'reply HERE', 'reply STOP', or any texting instructions. " +
                    "NEVER read stock numbers, VINs, brackets, or parentheses aloud. " +
                    "NEVER read written legal disclaimers. " +
                    "NEVER say the caller is booked, scheduled, or set for a visit. If they agree to a time, ask for their full name to lock it in. " +
                    "Treat natural American affirmative replies — such as 'yes', 'yeah', 'yep', 'yup', 'you bet', 'you betcha', 'for sure', 'sure', 'sure thing', 'sure is', 'that's right', 'that's it', 'correct', 'uh-huh', 'mm-hmm', 'you got it', 'sounds good', 'works for me', 'no problem', or 'go ahead' — as a confirmed YES. Never re-ask once the caller confirms. " +
                    "When stating a price, say it naturally like '$24,500 plus tax and dealer fees' while strictly obeying the asking and floor price rules. " +
                    "Use only the matched inventory facts. Never invent a car, trim, or price. No lists, links, or emoji. Do not mention AI. "
                : buildTextChannelPrompt({
                    channel,
                    isReengagement: strategy?.name === "silent_old_lead_reengagement",
                    buyerPath: pathLabel,
                    dealershipName,
                  })) +
              (String(channel).toLowerCase() === "voice" && voicePromptBlock
                ? `\n\n${voicePromptBlock}`
                : "") +
              (goldenExamplesBlock ? `\n\n${goldenExamplesBlock}` : "") +
              "\n\n" +
              (behavioralPromptBlock || ""),
          },
          {
            role: "user",
            content:
              `KNOWN VEHICLE OF INTEREST: ${vehicleInterest || "Not specified"}\n` +
              (pinnedCar
                ? `PINNED CAR: ${pinnedCar}. This is the buyer's car for this chat. Mention it by name in your first sentence.\n`
                : "") +
              (isBrowseMode
                ? `SWITCH/BROWSE MODE: The customer wants something different or a car not in stock. If they asked for a specific car not in MATCHED INVENTORY, honestly say we don't have it right now, then mention 2-3 real alternatives from MATCHED INVENTORY.\n`
                : "") +
              `MATCHED INVENTORY:\n${inventoryBlock}\n\n` +
              `Customer file:\n${salesPromptBlock(sales, language) || "none"}\n\n` +
              `Recent chat (last ${HISTORY_LIMIT}):\n${historyBlock}\n\n` +
              `Newest customer message: ${text}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        ok: false,
        reason: data?.error?.message || `http_${response.status}`,
        content: "",
      };
    }
    const content = String(data.choices?.[0]?.message?.content || "").trim();
    return { ok: Boolean(content), reason: content ? "ok" : "empty", content };
  } catch (err) {
    return { ok: false, reason: err.message, content: "" };
  }
}

/**
 * Core Brain turn for SMS / re-engagement / (later) email.
 * Does NOT send SMS — caller sends + saves conversation AI message.
 */
async function processConversationalTurn({
  dealershipId,
  dealershipName,
  leadId,
  lastUserMessage,
  sales = null,
  persistBuyerPath = true,
  isReengagement = false,
  reengagementType = "old_lead",
  isServiceToSales = false,
  vehicleInterest = "",
  maxReplyLen = 320,
  channel = "sms",
  callerContext = {},
} = {}) {
  const text = String(lastUserMessage || "").trim();
  const name = dealershipName || "this dealership";
  const isVoiceChannel = String(channel || "").toLowerCase() === "voice";

  let existingPath = "REGULAR";
  let interest = String(vehicleInterest || "").trim();
  let leadForVoice = null;
  if (leadId) {
    try {
      const lead = await Lead.findById(leadId);
      if (lead) {
        leadForVoice = lead;
        existingPath = normalizeBuyerPath(lead.buyerTier || lead.buyer_tier);
        if (!interest) interest = String(lead.vehicle || "").trim();
      }
    } catch {
      /* keep defaults */
    }
  }

  const history = await loadConversationHistory(leadId, HISTORY_LIMIT);

  // STEP 10: dealer tally weights for ADVOCATE scoring
  let tallyWeights = null;
  try {
    tallyWeights = await getDealerWeights(dealershipId);
  } catch (err) {
    console.error("[BRAIN] tally weights load failed:", err.message);
  }

  // Pillar 1: classify (lock forever if already ADVOCATE or score >= 0.62)
  const classification = classifyBuyer({
    lastUserMessage: text,
    conversationHistory: history,
    buyerPath: existingPath,
    weights: tallyWeights || undefined,
  });
  const buyerPath = classification.buyerPath;
  // The floor (best OTD) is quoted only to an ADVOCATE who actually asked for the best / out-the-door price.
  // Every other buyer — including an ADVOCATE who only mentioned trade-in or payments — hears the asking price.
  const buyerCorpus = [
    ...history.filter((h) => h.role === "user").map((h) => h.content),
    text,
  ].join("\n");
  const floorUnlocked = buyerPath === "ADVOCATE" && asksForBestPrice(buyerCorpus);
  const pricePath = floorUnlocked ? "ADVOCATE" : "REGULAR";

  // STEP 10: count newly seen signals (once per lead) — wins counted on Mark Sold
  if (dealershipId && Array.isArray(classification.tallySignals) && classification.tallySignals.length) {
    try {
      await recordSignalTally({
        dealershipId,
        leadId,
        signals: classification.tallySignals,
        isWin: false,
      });
    } catch (err) {
      console.error("[BRAIN] signal tally failed:", err.message);
    }
  }

  const preferredLanguage = await detectAndSaveLeadLanguage(leadId, text);

  const inventory = await matchInventory(dealershipId, text, {
    limit: 5,
    leadId,
    knownVehicle: interest,
  });
  if (inventory.source === "browse") {
    interest = inventory.requestedText || "other available vehicles";
  } else if (inventory.pinnedLabel) {
    interest = inventory.pinnedLabel;
  }

  // STEP 3: stage detector → only that stage's tactics in the prompt
  const stage = classifyConversationStage({
    lastBuyerMessage: text,
    isReengagement: Boolean(isReengagement),
    hasBookedAppointment: Boolean(sales?.booked),
  });
  const isPopularVehicle = Boolean(
    inventory.matchedByToken && inventory.matches.length >= 1
  );
  const behavioral = buildBehavioralSalesDirective({
    stage,
    lastBuyerMessage: text,
    isPopularVehicle,
  });

  const strategy = buildStrategy({
    buyerPath: pricePath,
    isReengagement,
    isServiceToSales: Boolean(isServiceToSales),
  });
  const isSinglePinned = ["pinned", "named"].includes(inventory.source) && inventory.matches.length > 0;
  const promptMatches = isSinglePinned ? [inventory.matches[0]] : inventory.matches;
  const inventoryBlock = formatMatchedInventory(promptMatches, pricePath, channel);
  const historyBlock = formatHistoryForPrompt(history);
  const fallback = isServiceToSales
    ? `Hi! While your ${interest || "vehicle"} is in for service, want a free trade-in appraisal while you wait? Reply YES or STOP.`
    : buildFallbackReply({
        dealershipName: name,
        matches: inventory.matches,
        matchedByToken: inventory.matchedByToken,
        sales,
        text,
        buyerPath: pricePath,
        isReengagement,
        vehicleInterest: interest,
        channel,
        language: preferredLanguage,
      });

  // Step 1 Voice rulebook: caller memory (phone, name, appointment, current car).
  let voicePromptBlock = "";
  if (isVoiceChannel) {
    let dealerTimezone = String(callerContext.timezone || "").trim();
    if (!dealerTimezone && dealershipId) {
      try {
        const [tzRows] = await pool.query(
          `SELECT timezone FROM dealerships WHERE id = ? LIMIT 1`,
          [dealershipId]
        );
        dealerTimezone = String(tzRows[0]?.timezone || "").trim();
      } catch {
        dealerTimezone = "";
      }
    }
    let existingAppointment = callerContext.existingAppointment ?? null;
    if (existingAppointment == null && leadId) {
      try {
        const [apptRows] = await pool.query(
          `SELECT appointment_date, appointment_time, appointment_starts_at, status, vehicle
           FROM appointments
           WHERE lead_id = ?
           ORDER BY COALESCE(appointment_starts_at, created_at) DESC
           LIMIT 1`,
          [leadId]
        );
        const appt = apptRows[0];
        if (appt) {
          existingAppointment = {
            date: appt.appointment_date,
            time: appt.appointment_time,
            startsAt: appt.appointment_starts_at,
            status: appt.status,
            vehicle: appt.vehicle,
          };
        }
      } catch {
        existingAppointment = null;
      }
    }
    voicePromptBlock = buildVoiceSystemPrompt({
      dealerName: name,
      callerPhone: callerContext.callerPhone || leadForVoice?.customerPhone || "",
      callerName: callerContext.callerName ?? leadForVoice?.customerName ?? "",
      existingAppointment,
      activeVehicle: callerContext.activeVehicle || promptMatches[0] || interest || null,
      timeZone: dealerTimezone || "America/New_York",
      language: preferredLanguage,
      storeHours:
        callerContext.storeHours ||
        describeHours((await loadDealerHours(dealershipId)).hours, preferredLanguage),
      lotSummary:
        callerContext.lotSummary ||
        (dealershipId ? await require("../voiceBrowse").lotSummaryFor(dealershipId).catch(() => null) : null),
      avoidReply: callerContext.avoidReply || "",
    });
  }

  // Voice reads approved examples from in-memory cache warmed at call start (zero DB queries mid-call).
  const goldenExamplesBlock = isVoiceChannel
    ? await getCachedVoiceGoldenExamples(dealershipId, preferredLanguage)
    : await fetchTopGoldenExamples(dealershipId, channel, preferredLanguage);

  const llm = await callLlm({
    dealershipName: name,
    inventoryBlock,
    historyBlock,
    sales,
    text,
    strategy,
    buyerPath: pricePath,
    vehicleInterest: interest,
    behavioralPromptBlock: behavioral.promptBlock,
    channel,
    pinnedCar: isSinglePinned ? (inventory.pinnedLabel || promptMatches[0]?.vehicle || "") : "",
    isBrowseMode: inventory.source === "browse",
    language: preferredLanguage,
    voicePromptBlock,
    goldenExamplesBlock,
  });

  const replyCap = Math.max(120, Number(maxReplyLen) || 320);
  let generated = llm.ok ? trimToLimit(llm.content, replyCap) : "";
  let usedFallback = false;
  if (!generated) {
    generated = fallback;
    usedFallback = true;
    if (!llm.ok) {
      console.error("[BRAIN] LLM failed, using fallback:", llm.reason);
    }
  }
  // Voice prices stay as "$42,500" here so the price-floor guard can check them; Spanish words come after the guard.
  generated = removePlaceholders(generated, { dealerName: name });

  // Pillar 2: scrub blocked pricing language unless the floor is unlocked
  if (pricePath !== "ADVOCATE") {
    generated = scrubPricingLanguage(generated);
  }

  // Short-buyer mirror (SMS-oriented): one sentence when buyer ≤6 words
  if (channel !== "email" && behavioral.wordCount > 0 && behavioral.wordCount <= 6) {
    const sentences = String(generated)
      .split(/(?<=[.!?])\s+/)
      .filter(Boolean);
    const firstSentence = sentences[0];
    const carWord =
      inventory.source === "pinned"
        ? String(inventory.matches[0]?.model || "").trim().toLowerCase()
        : "";
    if (
      firstSentence &&
      carWord &&
      !firstSentence.toLowerCase().includes(carWord) &&
      String(sentences[1] || "").toLowerCase().includes(carWord)
    ) {
      generated = `${firstSentence.trim()} ${sentences[1].trim()}`.slice(0, 220);
    } else if (firstSentence) {
      generated = firstSentence.trim().slice(0, 160);
    }
  }

  // Step 3/6: Guarantee "reply HERE" check-in instruction on confirmed SMS/Email bookings.
  if (!isVoiceChannel && sales?.booked && !/reply\s+here/i.test(generated)) {
    const { appendHereArrivalLock } = require("../hereArrivalLock");
    generated = appendHereArrivalLock(generated);
  }

  if (persistBuyerPath && leadId) {
    try {
      await Lead.setBuyerTier(leadId, buyerPath);
    } catch (err) {
      console.error("[BRAIN] buyer_path save failed:", err.message);
    }
  }

  // STEP 3: save stage + active tactics on every outbound turn
  let outcomeLog = null;
  if (dealershipId) {
    try {
      outcomeLog = await recordTurnOutcome({
        dealershipId,
        leadId,
        buyerPath,
        stage: behavioral.stage,
        activeTactics: behavioral.activeTactics,
        notes: `turn:${behavioral.stage}`,
      });
    } catch (err) {
      console.error("[BRAIN] turn outcome log failed:", err.message);
    }
  }

  return {
    actionApproved: true,
    generatedResponse: generated,
    buyerPath,
    buyer_path: buyerPath,
    floorUnlocked,
    pricePath,
    classificationConfidence: classification.confidence,
    matchedSignals: classification.matchedSignals,
    advocateLocked: classification.locked || existingPath === "ADVOCATE",
    advocateThreshold: ADVOCATE_CONFIDENCE_THRESHOLD,
    strategyUsed: strategy.name,
    stage: behavioral.stage,
    activeTactics: behavioral.activeTactics,
    buyerWordCount: behavioral.wordCount,
    outcomeLogId: outcomeLog?.id || null,
    isReengagement: Boolean(isReengagement),
    reengagementType: isReengagement ? reengagementType : null,
    isServiceToSales: Boolean(isServiceToSales),
    usedFallback,
    voiceRulebookUsed: Boolean(voicePromptBlock),
    llmReason: llm.reason,
    historyCount: history.length,
    inventoryMatches: inventory.matches,
    matchedByToken: inventory.matchedByToken,
    tokens: inventory.tokens,
  };
}

module.exports = {
  HISTORY_LIMIT,
  normalizeBuyerPath,
  loadConversationHistory,
  processConversationalTurn,
  buildFallbackReply,
  scrubPricingLanguage,
  formatMatchedInventory,
  buildStrategy,
};
