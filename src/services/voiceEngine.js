/**
 * STEP 2/3 shared Voice engine.
 * Carrier adapters stay outside this file.
 * startCall → listen → reply → transfer → hang up.
 * STEP 3: greeting, short spoken replies, same price floor, below-floor transfer offer.
 * Each function returns one action: say_listen, transfer, or hangup.
 */
const { randomUUID } = require("crypto");
const pool = require("../config/database");
const Lead = require("../models/Lead");
const Conversation = require("../models/Conversation");
const { normalizePhone } = require("../utils/smsPhone");
const { isAiPaused } = require("./aiAuthorizationService");
const { shouldSkipAiReply } = require("./collisionGuardService");
const { processConversationalTurn } = require("./brain/model31BrainService");
const { matchInventory } = require("./brain/inventoryMatchService");
const {
  clampRingSeconds,
  salesLinePhones,
  shouldStaffRingFirst,
  isWithinBusinessHours,
  nextOpeningInfo,
} = require("./voiceAnswerMode");
const { sendBuyerMissedSms, sendCloserCallbackSms } = require("./voiceTransferAlert");
const { finalizeVoiceCall } = require("./voiceCallClose");
const {
  maybeBookVoiceAppointment,
  guardVoiceReply,
  parseBookingMemory,
  isRealName,
} = require("./voiceAppointmentService");
const { classifyConfirmation, buyerAgrees } = require("./bookingGuard");
const {
  guardAiReply,
  effectiveQuoteFloor,
  extractQuotedPrices,
  enforceNeverBelowFloor,
} = require("./model31ComplianceGuard");

const PAUSED_LINE = "Our team will help you from here. Please stay on the line.";
const HANGUP_LINE = "Thanks for calling. Goodbye.";
const TRANSFER_LINE = "I will connect you now. Please hold.";
const TRANSFER_OFFER =
  "I cannot go that low. I can connect you with a salesperson if you want.";
const REPEAT_LINE = "Sorry, I didn't quite catch that — how can I help you today?";
const SILENCE_GOODBYE_LINE =
  "It looks like we got disconnected. Feel free to call us back anytime. Goodbye.";
const NO_CAR_LINE = "I do not see that car on the lot right now. What else can I help with?";
const CONSENT_LINE = "If we miss you, can I text you?";
const MISSED_SMS_LINE = "Sorry we missed you. I sent you a text. Goodbye.";
const MISSED_MESSAGE_LINE =
  "Sorry we missed you. Please leave your name and number after the tone.";
const NO_TRANSFER_LINE =
  "I cannot connect you right now. Please leave your name and number, and we will call you back.";

const HANGUP_RE =
  /^\s*(bye|goodbye|good bye|hang up|that's all|thats all|no thanks|stop)\s*[.!]?\s*$/i;
const TRANSFER_RE =
  /\b((talk|speak|connect|transfer)( me)?( to| with)? (a |the )?(salesperson|sales person|sales rep|sales|someone|a person|person|human|manager|closer|bdc|rep|agent)|transfer( me)?|live (person|agent|rep)|real person|human please|(get|give) me (a |the )?(salesperson|sales person|manager|person|human)|want (a |the )?(salesperson|sales person|person|human|manager))\b/i;

function actionSayListen(say) {
  return { action: "say_listen", say: String(say || "").trim(), listen: true };
}

function actionTransfer(say, transferTo, dialPhones, timeoutSeconds = 15, whisper = "") {
  return {
    action: "transfer",
    say: String(say || TRANSFER_LINE).trim(),
    listen: false,
    transferTo: transferTo === "bdc" ? "bdc" : "senior_closer",
    dialPhones: Array.isArray(dialPhones) ? dialPhones : [],
    timeoutSeconds: Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 15,
    whisper: String(whisper || "").trim(),
  };
}

function actionHangup(say) {
  return { action: "hangup", say: String(say || HANGUP_LINE).trim(), listen: false };
}

function actionStaffRing(phones, timeoutSeconds) {
  return {
    action: "staff_ring",
    say: "",
    listen: false,
    dialPhones: Array.isArray(phones) ? phones.filter(Boolean) : [],
    timeoutSeconds: clampRingSeconds(timeoutSeconds),
  };
}

function staffRingPhones(dealer) {
  const stored = phoneList(dealer?.voice_staff_ring_phones);
  const phones = stored.length ? stored : salesLinePhones(dealer);
  const manager = normalizePhone(dealer?.sms_manager_mobile);
  return phones.filter((phone) => phone && phone !== manager);
}

function greetingFor(dealerName, context = {}) {
  const name = String(dealerName || "the dealership").trim() || "the dealership";
  const vehicle = String(context?.vehicle || "").trim();
  const firstName = String(context?.firstName || "").trim();
  if (vehicle) {
    const channel = String(context?.lastChannel || "").toLowerCase();
    const how =
      channel === "email"
        ? "you emailed us about"
        : channel === "sms"
          ? "you texted us about"
          : "you asked us about";
    const hi = firstName ? `Thanks for calling ${name}, ${firstName}!` : `Thanks for calling ${name}!`;
    return `${hi} This call may be recorded. Are you calling about the ${vehicle} ${how}?`;
  }
  return `Thanks for calling ${name}! I'm the virtual assistant, and this call may be recorded. How can I help you?`;
}

function speakForPhone(text, { maxSentences = 2 } = {}) {
  let next = String(text || "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/www\.\S+/gi, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/[*_`#]+/g, "")
    .replace(/[\(\[]\s*(?:stock|stk|vin|ref|nr)[^\)\]]*[\)\]]/gi, "")
    .replace(/\b(?:stock|stk)\s*#?\s*[a-z0-9-]+\b/gi, "")
    .replace(/[^.!?]*\breply\s+here\b[^.!?]*[.!?]?/gi, "")
    .replace(/[^.!?]*\breply\s+stop\b[^.!?]*[.!?]?/gi, "")
    .replace(/\s*·\s*/g, ", ")
    .replace(/\s+,/g, ",")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = next.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (maxSentences > 0) {
    next = sentences.slice(0, maxSentences).join(" ").trim();
  }
  if (next.length > 240) next = next.slice(0, 237).trim();
  return next;
}

function buyerAskedPrices(text) {
  const src = String(text || "");
  const mileage = new Set();
  src.replace(/\b(\d{1,3}(?:,\d{3})+|\d{3,6})\s*(miles|mi)\b/gi, (_, raw) => {
    const amount = Number(String(raw).replace(/,/g, ""));
    if (Number.isFinite(amount)) mileage.add(amount);
    return _;
  });
  const amounts = [];
  const pushAmount = (amount) => {
    if (!Number.isFinite(amount) || amount < 1000) return;
    if (amount >= 1980 && amount <= 2035) return;
    if (mileage.has(amount)) return;
    amounts.push(amount);
  };
  extractQuotedPrices(src).forEach((item) => pushAmount(item.amount));
  const written = src.match(/\b\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\b/g) || [];
  written.forEach((raw) => pushAmount(Number(String(raw).replace(/,/g, ""))));
  const bare = src.match(/\b\d{4,6}\b/g) || [];
  bare.forEach((raw) => pushAmount(Number(raw)));
  return amounts;
}

function asksAboutCar(text) {
  return /\b(have|available|got|price|cost|how much|looking for|interested in|car|vehicle|suv|truck|accord|camry|civic|corolla|rav4|f-?150|silverado|mustang)\b/i.test(
    String(text || "")
  );
}

function inventorySpokenAnswer(top) {
  if (!top) return "";
  const label =
    String(top.vehicle || "").trim() ||
    [top.year, top.make, top.model, top.trim].filter(Boolean).join(" ");
  if (!label) return "";
  const trim = String(top.trim || "").trim();
  let line = `Yes, we've got a ${label}`;
  if (trim && !new RegExp(`\\b${trim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(line)) {
    line += ` ${trim}`;
  }
  if (top.color) line += ` in ${top.color}`;
  if (top.mileage != null && top.mileage !== "") {
    line += ` with ${Number(top.mileage).toLocaleString("en-US")} miles`;
  }
  if (Number(top.askingPrice) > 0) {
    line += ` at $${Math.round(Number(top.askingPrice)).toLocaleString("en-US")} plus tax and dealer fees`;
  }
  return `${line}.`;
}

async function rememberVehicle(leadId, top) {
  if (!leadId || !top) return;
  const label =
    String(top.vehicle || "").trim() ||
    [top.year, top.make, top.model, top.trim].filter(Boolean).join(" ");
  if (!label) return;
  try {
    await Lead.updateSalesFacts(leadId, { vehicle: label });
  } catch (err) {
    console.error("[VOICE] vehicle save failed:", err.message);
  }
}

async function matchedVehicle(dealershipId, leadId, text) {
  const lead = leadId ? await Lead.findById(leadId) : null;
  const inventory = await matchInventory(dealershipId, text, {
    limit: 3,
    leadId,
    knownVehicle: String(lead?.vehicle || "").trim(),
  });
  return {
    lead,
    source: inventory.source,
    matched: Boolean(inventory.matchedByToken),
    top: inventory.matchedByToken ? inventory.matches?.[0] || null : null,
  };
}

async function belowFloorPush(dealershipId, leadId, text) {
  const asked = buyerAskedPrices(text);
  if (!asked.length) return false;
  const found = await matchedVehicle(dealershipId, leadId, text);
  if (!found.top) return false;
  const floor = effectiveQuoteFloor({
    oemMapPrice: found.top.oemMapPrice,
    minPrice: found.top.minPrice,
    floorPrice: found.top.minPrice,
  });
  const asking = Number(found.top.askingPrice) || 0;
  const regular = String(found.lead?.buyerTier || "REGULAR").toUpperCase() !== "ADVOCATE";
  const limit = regular && asking > 0 ? asking : floor;
  if (limit == null) return false;
  return asked.some((amount) => amount < limit);
}

async function hardenSpokenReply(dealer, lead, text, reply, vehicle) {
  const guarded = await guardAiReply({
    dealershipId: dealer.id,
    text: reply,
    leadId: lead?.id || null,
    customerText: text,
    vehicleHint: vehicle,
    channel: "voice",
  });
  let next = guarded.text || reply;
  const regular = String(lead?.buyerTier || "REGULAR").toUpperCase() !== "ADVOCATE";
  const asking = Number(vehicle?.askingPrice) || 0;
  if (regular && asking > 0) {
    next = enforceNeverBelowFloor(next, asking).text;
  }
  return speakForPhone(next);
}

function phoneList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((item) => normalizePhone(item)).filter(Boolean))];
  }
  const text = String(raw || "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      return phoneList(JSON.parse(text));
    } catch {
      return [];
    }
  }
  return [...new Set(text.split(/[,\s]+/).map((item) => normalizePhone(item)).filter(Boolean))];
}

async function loadDealer(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, phone, timezone, senior_closer_mobile, sms_manager_mobile,
            voice_answer_mode, voice_hours_json, voice_staff_ring_phones, voice_bdc_phones,
            voice_ring_seconds, voice_transfer_seconds, voice_transfer_target,
            voice_test_mode, voice_test_transfer_phone
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

async function loadCall(callId) {
  const [rows] = await pool.query(`SELECT * FROM voice_calls WHERE id = ? LIMIT 1`, [callId]);
  return rows[0] || null;
}

function transferChoice(dealer, spoken) {
  const wantsBdc = /\bbdc\b/i.test(String(spoken || ""));
  const preferred = String(dealer?.voice_transfer_target || "senior_closer")
    .trim()
    .toLowerCase();
  const closer = normalizePhone(dealer?.senior_closer_mobile);
  const bdc = phoneList(dealer?.voice_bdc_phones);
  const manager = normalizePhone(dealer?.sms_manager_mobile);
  const withoutManager = (phones) => phones.filter((phone) => phone && phone !== manager);

  if ((wantsBdc || preferred === "bdc") && withoutManager(bdc).length) {
    return { transferTo: "bdc", dialPhones: withoutManager(bdc) };
  }
  if (closer && closer !== manager) {
    return { transferTo: "senior_closer", dialPhones: [closer] };
  }
  if (withoutManager(bdc).length) {
    return { transferTo: "bdc", dialPhones: withoutManager(bdc) };
  }
  return { transferTo: "senior_closer", dialPhones: [] };
}

function namedBuyer(lead) {
  const rawName = String(lead?.customerName || "").trim();
  if (!rawName || /^\+?\d[\d\s().-]*$/.test(rawName)) return "";
  return rawName.split(/\s+/)[0];
}

function budgetSpoken(budget) {
  const raw = String(budget || "").trim();
  if (!raw) return "";
  if (/k\b/i.test(raw) || /~\$/.test(raw)) {
    return raw.replace(/^~/, "");
  }
  const amount = Number(String(raw).replace(/[^0-9.]/g, ""));
  if (Number.isFinite(amount) && amount >= 1000) {
    return `$${Math.round(amount / 1000)}k`;
  }
  return raw.startsWith("$") ? raw : `$${raw}`;
}

function whisperLine(lead) {
  const who = namedBuyer(lead);
  const vehicle = String(lead?.vehicle || "").trim() || "a vehicle";
  const budget = budgetSpoken(lead?.budget);
  const tier =
    lead?.isAdvocate || String(lead?.buyerTier || "").toUpperCase() === "ADVOCATE"
      ? "Advocate"
      : "Regular";
  const buyerBit = who ? `Buyer ${who}` : "Buyer";
  const budgetBit = budget ? `, budget ~${budget.replace(/^~/, "")}` : "";
  return `${buyerBit}, ${vehicle}${budgetBit}, ${tier}. Connecting now.`;
}

function missedBuyerSms(lead) {
  const name = namedBuyer(lead);
  const vehicle = String(lead?.vehicle || "").trim();
  const about = vehicle ? ` about the ${vehicle}` : "";
  const hello = name ? `Sorry we missed you, ${name}!` : "Sorry we missed you!";
  return `${hello} Our team will reach out shortly${about}. Reply STOP to opt out.`;
}

function leadHasSmsConsent(lead) {
  return Boolean(lead?.tcpaConsentStatus && lead?.consentTimestamp);
}

async function saveVoiceConsent(leadId, callId) {
  if (!leadId) return;
  await pool.query(
    `UPDATE leads
     SET tcpa_consent_status = 1,
         consent_timestamp = COALESCE(consent_timestamp, UTC_TIMESTAMP()),
         consent_source = COALESCE(NULLIF(consent_source, ''), 'voice_call'),
         consent_ip_or_signature = COALESCE(NULLIF(consent_ip_or_signature, ''), ?)
     WHERE id = ?`,
    [String(callId || "voice_call").slice(0, 191), leadId]
  );
}

function transferTimeout(dealer) {
  const seconds = Number(dealer?.voice_transfer_seconds);
  return seconds > 0 ? seconds : 15;
}

async function findOrCreateLead(dealershipId, phone) {
  const existing = phone ? await Lead.findByPhone(dealershipId, phone) : null;
  if (existing) return existing;
  return Lead.create({
    customerName: phone || "Voice caller",
    customerPhone: phone || null,
    dealershipId,
    source: "Voice",
    pipeline: "DEALERSHIP",
    status: "NEW",
    score: 50,
    tier: "Tier B",
    notes: "Created from inbound voice call",
  });
}

async function saveTurn(leadId, senderType, text) {
  const message = String(text || "").trim();
  if (!leadId || !message) return null;
  return Conversation.createMessage({
    leadId,
    senderType,
    message,
    channel: "voice",
  });
}

async function markCall(callId, fields) {
  const sets = [];
  const values = [];
  Object.entries(fields).forEach(([key, value]) => {
    sets.push(`${key} = ?`);
    values.push(value);
  });
  if (!sets.length) return;
  values.push(callId);
  await pool.query(`UPDATE voice_calls SET ${sets.join(", ")} WHERE id = ?`, values);
}

async function saveBookingState(callId, booking) {
  if (!callId || !booking) return;
  try {
    await markCall(callId, {
      booking_stage: booking.stage || null,
      booking_memory: booking.memory ? JSON.stringify(booking.memory) : null,
    });
  } catch (err) {
    console.error("[VOICE] booking memory save failed:", err.message);
  }
}

async function saveCallState(call, patch = {}) {
  if (!call?.id) return null;
  const memory = parseBookingMemory(call.booking_memory, call.from_number || "");
  Object.assign(memory, patch);
  const stage = patch.stage !== undefined ? patch.stage : call.booking_stage || null;
  delete memory.stage;
  await saveBookingState(call.id, { stage, memory });
  return memory;
}

async function aiBlocked(dealershipId, leadId, phone) {
  if (await isAiPaused()) return true;
  const gate = await shouldSkipAiReply({
    dealershipId,
    leadId,
    buyerPhone: phone,
  });
  return Boolean(gate.skip);
}

async function spokenReply(dealer, leadId, text) {
  if (await belowFloorPush(dealer.id, leadId, text)) {
    return speakForPhone(TRANSFER_OFFER);
  }

  const found = await matchedVehicle(dealer.id, leadId, text);
  if (asksAboutCar(text) && found.source !== "browse") {
    if (found.top) {
      await rememberVehicle(leadId, found.top);
      return hardenSpokenReply(
        dealer,
        found.lead,
        text,
        inventorySpokenAnswer(found.top),
        found.top
      );
    }
    if (found.matched === false && /\b(accord|camry|civic|corolla|rav4|f-?150|silverado|mustang)\b/i.test(text)) {
      return speakForPhone(NO_CAR_LINE);
    }
  }

  const decision = await processConversationalTurn({
    dealershipId: dealer.id,
    dealershipName: dealer.name,
    leadId,
    lastUserMessage: text,
    persistBuyerPath: true,
    maxReplyLen: 220,
    channel: "voice",
  });
  const reply = String(decision?.generatedResponse || "").trim() ||
    "I can help with that. What car are you looking at?";
  const top = decision?.matchedByToken ? decision.inventoryMatches?.[0] || found.top : found.top;
  if (top) await rememberVehicle(leadId, top);
  return hardenSpokenReply(dealer, found.lead, text, reply, top);
}

async function loadCallerContext(leadId) {
  if (!leadId) return { firstName: "", vehicle: "", lastChannel: "" };
  try {
    const [leadRows] = await pool.query(
      `SELECT customer_name, vehicle,
              CASE WHEN pinned_vehicle_at >= UTC_TIMESTAMP() - INTERVAL 48 HOUR THEN pinned_vehicle_label ELSE NULL END AS pinned_label
       FROM leads
       WHERE id = ?
       LIMIT 1`,
      [leadId]
    );
    const leadRow = leadRows[0];
    if (!leadRow) return { firstName: "", vehicle: "", lastChannel: "" };
    const vehicle = String(leadRow.pinned_label || leadRow.vehicle || "").trim();
    const firstName = namedBuyer({ customerName: leadRow.customer_name });
    const [msgRows] = await pool.query(
      `SELECT channel
       FROM conversation_messages
       WHERE lead_id = ?
         AND (channel IS NULL OR channel <> 'voice')
       ORDER BY created_at DESC
       LIMIT 5`,
      [leadId]
    );
    let lastChannel = "";
    if (msgRows.length) {
      const ch = String(msgRows[0].channel || "").trim().toLowerCase();
      lastChannel = ch === "email" ? "email" : "sms";
    }
    return { firstName, vehicle, lastChannel };
  } catch (err) {
    console.error("[VOICE] caller context load failed:", err.message);
    return { firstName: "", vehicle: "", lastChannel: "" };
  }
}

async function greetAi(call, dealer) {
  const context = await loadCallerContext(call.lead_id);
  const greeting = speakForPhone(greetingFor(dealer.name, context), { maxSentences: 0 });
  await markCall(call.id, { status: "ai_active" });
  await saveTurn(call.lead_id, "AI", greeting);
  return {
    callId: call.id,
    leadId: call.lead_id,
    dealershipId: dealer.id,
    ...actionSayListen(greeting),
  };
}

async function startCall({ callId, dealershipId, from, to, carrier, now } = {}) {
  const id = String(callId || `vcall_${randomUUID().slice(0, 12)}`).slice(0, 128);
  const dealer = await loadDealer(dealershipId);
  if (!dealer) {
    return { callId: id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }

  const fromNumber = normalizePhone(from) || String(from || "").trim();
  const toNumber = normalizePhone(to) || String(to || "").trim();
  const lead = await findOrCreateLead(dealer.id, fromNumber);

  await pool.query(
    `INSERT INTO voice_calls
      (id, dealership_id, lead_id, from_number, to_number, carrier, status, started_at)
     VALUES (?, ?, ?, ?, ?, ?, 'ai_active', UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE
       dealership_id = VALUES(dealership_id),
       lead_id = VALUES(lead_id),
       from_number = VALUES(from_number),
       to_number = VALUES(to_number),
       carrier = VALUES(carrier),
       status = 'ai_active',
       started_at = COALESCE(started_at, UTC_TIMESTAMP())`,
    [id, dealer.id, lead.id, fromNumber || null, toNumber || null, String(carrier || "").trim() || null]
  );

  const when = now instanceof Date ? now : new Date();
  const ringPhones = staffRingPhones(dealer);
  if (shouldStaffRingFirst(dealer, when) && ringPhones.length) {
    await markCall(id, { status: "staff_ring" });
    return {
      callId: id,
      leadId: lead.id,
      dealershipId: dealer.id,
      ...actionStaffRing(ringPhones, dealer.voice_ring_seconds),
    };
  }

  if (await aiBlocked(dealer.id, lead.id, fromNumber)) {
    return beginTransfer({ id, lead_id: lead.id, dealership_id: dealer.id, from_number: fromNumber }, dealer, PAUSED_LINE);
  }

  return greetAi({ id, lead_id: lead.id }, dealer);
}

async function handleStaffResult(callId, dialStatus) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  const dealer = await loadDealer(call.dealership_id);
  if (!dealer) {
    return { callId, leadId: call.lead_id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }

  const status = String(dialStatus || "").trim().toLowerCase();
  if (status === "completed" || status === "answered") {
    await pool.query(
      `UPDATE voice_calls
       SET status = 'completed',
           ended_at = COALESCE(ended_at, UTC_TIMESTAMP())
       WHERE id = ?`,
      [callId]
    );
    await finalizeVoiceCall(callId, { status: "completed" });
    return { callId, leadId: call.lead_id, dealershipId: dealer.id, ...actionHangup("") };
  }

  if (await aiBlocked(dealer.id, call.lead_id, call.from_number)) {
    await markCall(callId, { missed: 1 });
    return beginTransfer(call, dealer, PAUSED_LINE);
  }

  return greetAi(call, dealer);
}

function knownCallerInfo(call, lead) {
  const mem = parseBookingMemory(call?.booking_memory, call?.from_number || "");
  const name = isRealName(mem.name)
    ? mem.name
    : isRealName(lead?.customerName)
      ? lead.customerName
      : "";
  const phone = mem.phone || call?.from_number || lead?.customerPhone || "";
  const first = name ? name.split(/\s+/)[0] : "";
  return { name, first, phone, bothKnown: Boolean(name && phone) };
}

async function doTransfer(call, dealer, spoken = "", say = TRANSFER_LINE) {
  const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
  if (dealer?.voice_test_mode) {
    const testPhone = normalizePhone(dealer.voice_test_transfer_phone);
    if (!testPhone) {
      await saveCallState(call, { outcome: "test_mode_no_transfer" });
      return hangUp(call.id, "Test mode is active, so live transfers are turned off. Thanks for calling. Goodbye.");
    }
    const whisper = whisperLine(lead);
    const result = actionTransfer(say, "test_number", [testPhone], transferTimeout(dealer), whisper);
    await saveTurn(call.lead_id, "AI", result.say);
    await markCall(call.id, { status: "transferred", transferred_to: "test_number" });
    return { callId: call.id, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
  }
  const choice = transferChoice(dealer, spoken);
  if (!choice.dialPhones.length) {
    const info = knownCallerInfo(call, lead);
    await saveCallState(call, { outcome: "transfer_missed" });
    const closerPhone = normalizePhone(dealer?.senior_closer_mobile);
    if (closerPhone) {
      await sendCloserCallbackSms({
        dealershipId: dealer.id,
        closerPhone,
        body: `Missed transfer callback: ${info.name || "Caller"} (${info.phone || "no number"}).`,
      });
    }
    if (info.bothKnown) {
      const who = info.first ? `, ${info.first}` : "";
      return hangUp(call.id, `Sorry, no one is available right now${who}. Someone from our team will call you right back.`);
    }
    const result = actionSayListen(NO_TRANSFER_LINE);
    await saveTurn(call.lead_id, "AI", result.say);
    await markCall(call.id, { status: "ai_active" });
    return { callId: call.id, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
  }
  const whisper = whisperLine(lead);
  const result = actionTransfer(say, choice.transferTo, choice.dialPhones, transferTimeout(dealer), whisper);
  await saveTurn(call.lead_id, "AI", result.say);
  await markCall(call.id, { status: "transferred", transferred_to: choice.transferTo });
  return { callId: call.id, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
}

async function askTransferConsent(call) {
  const result = actionSayListen(CONSENT_LINE);
  await saveTurn(call.lead_id, "AI", result.say);
  await markCall(call.id, { status: "sms_consent" });
  return { callId: call.id, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
}

async function beginTransfer(call, dealer, say = TRANSFER_LINE, spoken = "", now = new Date()) {
  if (!dealer) {
    return { callId: call.id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }
  if (!isWithinBusinessHours(dealer, now)) {
    const open = nextOpeningInfo(dealer, now);
    const mem = parseBookingMemory(call.booking_memory, call.from_number || "");
    const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
    const callerName = mem.name || lead?.customerName || "Caller";
    const callerPhone = mem.phone || call.from_number || "";
    const line = `We're currently closed. Our Senior Closer will call you ${open.phrase}.`;
    await saveCallState(call, {
      outcome: `after_hours_callback:${open.shortLabel}`,
    });
    const closerPhone = normalizePhone(dealer.senior_closer_mobile);
    if (closerPhone) {
      await sendCloserCallbackSms({
        dealershipId: dealer.id,
        closerPhone,
        body: `After-hours callback (${open.phrase}): ${callerName} (${callerPhone || "no number"}).`,
      });
    }
    return hangUp(call.id, line);
  }
  const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
  if (!leadHasSmsConsent(lead)) {
    return askTransferConsent(call);
  }
  return doTransfer(call, dealer, spoken, say);
}

async function transferCall(callId, spoken = "", now = new Date()) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  await saveCallState(call, { transferRequested: true });
  const dealer = await loadDealer(call.dealership_id);
  return beginTransfer(call, dealer, TRANSFER_LINE, spoken, now);
}

async function whisperForCall(callId) {
  const call = await loadCall(callId);
  if (!call?.lead_id) return "Buyer. Connecting now.";
  const lead = await Lead.findById(call.lead_id);
  return whisperLine(lead);
}

async function finishMissedTransfer(call, dealer, now) {
  await pool.query(
    `UPDATE voice_calls
     SET status = 'missed',
         missed = 1,
         ended_at = COALESCE(ended_at, UTC_TIMESTAMP())
     WHERE id = ?`,
    [call.id]
  );
  const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
  const info = knownCallerInfo(call, lead);
  await saveCallState(call, { outcome: "transfer_missed" });
  const closerPhone = normalizePhone(dealer?.senior_closer_mobile);
  if (closerPhone) {
    await sendCloserCallbackSms({
      dealershipId: call.dealership_id,
      closerPhone,
      body: `Missed transfer callback: ${info.name || "Caller"} (${info.phone || "no number"}).`,
    });
  }
  let sms = { sent: false, reason: "NO_CONSENT" };
  if (leadHasSmsConsent(lead)) {
    sms = await sendBuyerMissedSms({
      dealershipId: call.dealership_id,
      leadId: call.lead_id,
      phone: call.from_number || lead?.customerPhone,
      body: missedBuyerSms(lead),
      now,
    });
  }
  if (sms.sent) {
    await saveTurn(call.lead_id, "AI", MISSED_SMS_LINE);
    await finalizeVoiceCall(call.id, { status: "missed" });
    return {
      callId: call.id,
      leadId: call.lead_id,
      dealershipId: call.dealership_id,
      smsSent: true,
      smsReason: null,
      ...actionHangup(MISSED_SMS_LINE),
    };
  }
  if (info.bothKnown) {
    const who = info.first ? `, ${info.first}` : "";
    const line = `Sorry we missed you${who}. Someone from our team will call you right back. Goodbye.`;
    await saveTurn(call.lead_id, "AI", line);
    await finalizeVoiceCall(call.id, { status: "missed" });
    return {
      callId: call.id,
      leadId: call.lead_id,
      dealershipId: call.dealership_id,
      smsSent: false,
      smsReason: sms.reason || "NO_CONSENT",
      ...actionHangup(line),
    };
  }
  await saveTurn(call.lead_id, "AI", MISSED_MESSAGE_LINE);
  return {
    callId: call.id,
    leadId: call.lead_id,
    dealershipId: call.dealership_id,
    smsSent: false,
    smsReason: sms.reason || "NO_CONSENT",
    ...actionSayListen(MISSED_MESSAGE_LINE),
  };
}

async function handleTransferResult(callId, dialStatus, now) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  const dealer = await loadDealer(call.dealership_id);
  if (!dealer) {
    return { callId, leadId: call.lead_id, ...actionHangup("This dealership line is not available. Goodbye.") };
  }
  const status = String(dialStatus || "").trim().toLowerCase();
  if (status === "completed" || status === "answered") {
    await pool.query(
      `UPDATE voice_calls
       SET status = 'completed',
           ended_at = COALESCE(ended_at, UTC_TIMESTAMP())
       WHERE id = ?`,
      [callId]
    );
    await finalizeVoiceCall(callId, { status: "completed" });
    return { callId, leadId: call.lead_id, dealershipId: dealer.id, ...actionHangup("") };
  }
  return finishMissedTransfer(call, dealer, now);
}

async function handleDialResult(callId, dialStatus, now) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  if (String(call.status || "") === "transferred") {
    return handleTransferResult(callId, dialStatus, now);
  }
  return handleStaffResult(callId, dialStatus);
}

async function hangUp(callId, say = HANGUP_LINE) {
  const call = await loadCall(callId);
  const result = actionHangup(say);
  if (call?.lead_id) await saveTurn(call.lead_id, "AI", result.say);
  if (call) {
    await pool.query(
      `UPDATE voice_calls
       SET status = 'completed',
           ended_at = COALESCE(ended_at, UTC_TIMESTAMP())
       WHERE id = ?`,
      [callId]
    );
    await finalizeVoiceCall(callId, { status: "completed" });
  }
  return {
    callId,
    leadId: call?.lead_id || null,
    dealershipId: call?.dealership_id || null,
    ...result,
  };
}

async function handleTurn(callId, text) {
  const call = await loadCall(callId);
  if (!call) {
    return { callId, ...actionHangup("This call is no longer active. Goodbye.") };
  }
  if (["completed", "missed", "failed"].includes(String(call.status || ""))) {
    return { callId, leadId: call.lead_id, ...actionHangup(HANGUP_LINE) };
  }

  const dealer = await loadDealer(call.dealership_id);
  const spoken = String(text || "").trim();
  if (spoken) await saveTurn(call.lead_id, "CUSTOMER", spoken);

  if (!spoken) {
    if (String(call.status || "") === "reask") {
      return hangUp(callId, SILENCE_GOODBYE_LINE);
    }
    const again = actionSayListen(REPEAT_LINE);
    await markCall(call.id, { status: "reask" });
    await saveTurn(call.lead_id, "AI", again.say);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...again };
  }

  if (String(call.status || "") === "reask") {
    await markCall(call.id, { status: "ai_active" });
  }

  if (HANGUP_RE.test(spoken) && String(call.status || "") !== "sms_consent") {
    return hangUp(callId, HANGUP_LINE);
  }

  if (String(call.status || "") === "sms_consent") {
    const decision = classifyConfirmation(spoken);
    if (decision === "no") {
      return doTransfer(call, dealer, spoken, TRANSFER_LINE);
    }
    if (decision === "yes") {
      await saveVoiceConsent(call.lead_id, callId);
      return doTransfer(call, dealer, spoken, TRANSFER_LINE);
    }
    const again = actionSayListen(CONSENT_LINE);
    await saveTurn(call.lead_id, "AI", again.say);
    return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...again };
  }

  const callMem = parseBookingMemory(call.booking_memory, call.from_number || "");
  if (String(call.booking_stage || "") === "transfer_offered") {
    await saveCallState(call, { stage: null });
    if (!callMem.bookingConfirmed && buyerAgrees(spoken)) {
      return transferCall(callId, spoken);
    }
  }

  if (
    !dealer ||
    (await aiBlocked(call.dealership_id, call.lead_id, call.from_number)) ||
    (!callMem.bookingConfirmed && TRANSFER_RE.test(spoken))
  ) {
    return transferCall(callId, spoken);
  }

  try {
    const appointment = await maybeBookVoiceAppointment(dealer, call, spoken);
    if (appointment) {
      await saveBookingState(call.id, appointment);
      if (appointment.booked && !appointment.alreadyBooked && appointment.say) {
        // Booking just completed: say goodbye and hang up (never transfer).
        return hangUp(callId, appointment.say);
      }
      if (appointment.say) {
        const booked = actionSayListen(appointment.say);
        await saveTurn(call.lead_id, "AI", booked.say);
        return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...booked };
      }
    }
  } catch (err) {
    console.error("[VOICE] Phone appointment failed:", err.message);
  }

  let reply = "I can help with that. What car are you looking at?";
  try {
    reply = await spokenReply(dealer, call.lead_id, spoken);
  } catch (err) {
    console.error("[VOICE] Brain turn failed:", err.message);
  }
  try {
    const fresh = (await loadCall(callId)) || call;
    if (reply === speakForPhone(TRANSFER_OFFER)) {
      await saveCallState(fresh, { stage: "transfer_offered" });
    } else {
      const guarded = await guardVoiceReply(dealer, fresh, reply);
      if (guarded) {
        await saveBookingState(call.id, guarded);
        if (guarded.say) reply = guarded.say;
        if (guarded.blocked) console.log(`[VOICE] Booking guard blocked a false "booked" reply on ${callId}.`);
      }
    }
  } catch (err) {
    console.error("[VOICE] Booking guard failed:", err.message);
  }
  const result = actionSayListen(reply);
  await saveTurn(call.lead_id, "AI", result.say);
  return { callId, leadId: call.lead_id, dealershipId: call.dealership_id, ...result };
}

module.exports = {
  startCall,
  handleTurn,
  handleStaffResult,
  handleDialResult,
  transferCall,
  whisperForCall,
  hangUp,
  greetingFor,
  speakForPhone,
  whisperLine,
};
