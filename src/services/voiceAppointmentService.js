/**
 * STEP 7 phone appointment booking + STEP 10.5-E booking memory + F confirmations.
 * A booked phone appointment is saved on the lead for the later showroom visit.
 * Memory (name / phone / day-time asked + collected on THIS call) is kept by
 * voiceEngine on voice_calls.booking_memory so no booking question repeats.
 * STEP F: the phone appointment is only created after the caller states their
 * full name on the call AND confirms the phone number read back to them.
 */
const Appointment = require("../models/Appointment");
const Lead = require("../models/Lead");
const { normalizePhone } = require("../utils/smsPhone");
const {
  claimsBooked,
  classifyConfirmation,
  buyerAgrees,
} = require("./bookingGuard");
const {
  extractRequestedSlot,
  findHost,
  listOpenSlots,
} = require("./smsSalesFlow");

const CANCEL_RE = /\b(cancel|never ?mind|forget it|change my mind|stop booking|don'?t book)\b/i;
const DAY_WORD_RE = /\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;

const NAME_STOP_WORDS = new Set([
  "today", "tomorrow", "monday", "tuesday", "wednesday", "thursday", "friday",
  "saturday", "sunday", "appointment", "test", "drive", "book", "schedule",
  "visit", "come", "in", "yes", "yeah", "yep", "no", "nope", "okay", "ok",
  "sure", "please", "thanks", "thank", "hi", "hello", "hey",
  "looking", "interested", "calling", "want", "wanna", "trying", "about",
  "here", "for", "a", "an", "the", "to", "at", "on", "is", "am", "my",
  "name", "isn", "was", "were", "this", "that", "what", "are", "your",
  "you", "do", "does", "can", "could", "would", "when", "how", "much",
  "it", "there", "any", "and", "sounds", "sound", "great", "good", "perfect",
  "works", "work", "fine", "cool", "awesome", "alright", "right", "correct",
  "deal", "lets", "let's", "do", "that's", "thats", "me",
]);

function wantsAppointment(text) {
  const blob = String(text || "").toLowerCase();
  if (!blob) return false;
  return (
    /\b(appointment|test drive|come in|visit|book|schedule)\b/.test(blob) ||
    (/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(blob) &&
      /\b\d{1,2}(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)?\b/.test(blob))
  );
}

function emptyBookingMemory(fromNumber = "") {
  return {
    name: "",
    phone: normalizePhone(fromNumber) || "",
    phoneConfirmed: false,
    phoneConfirmAsks: 0,
    bookingConfirmed: false,
    transferRequested: false,
    outcome: null,
    slot: null,
    dayWord: "",
    awaiting: null,
    asked: { name: false, lastName: false, phone: false, slot: false, phoneConfirm: false },
  };
}

function parseBookingMemory(raw, fromNumber = "") {
  const memory = emptyBookingMemory(fromNumber);
  if (!raw) return memory;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object") return memory;
    if (typeof parsed.name === "string") memory.name = parsed.name.trim();
    if (typeof parsed.phone === "string" && parsed.phone.trim()) {
      memory.phone = normalizePhone(parsed.phone) || parsed.phone.trim();
    }
    memory.phoneConfirmed = Boolean(parsed.phoneConfirmed);
    memory.phoneConfirmAsks = Number(parsed.phoneConfirmAsks) > 0 ? Number(parsed.phoneConfirmAsks) : 0;
    memory.bookingConfirmed = Boolean(parsed.bookingConfirmed);
    memory.transferRequested = Boolean(parsed.transferRequested);
    if (typeof parsed.outcome === "string" && parsed.outcome.trim()) {
      memory.outcome = parsed.outcome.trim();
    }
    if (parsed.slot && parsed.slot.date && parsed.slot.time) {
      memory.slot = {
        date: String(parsed.slot.date),
        time: String(parsed.slot.time),
        label: String(parsed.slot.label || `${parsed.slot.date} ${parsed.slot.time}`),
      };
    }
    if (typeof parsed.dayWord === "string") memory.dayWord = parsed.dayWord.trim().toLowerCase();
    if (parsed.awaiting === "lastName" || parsed.awaiting === "phoneConfirm") {
      memory.awaiting = parsed.awaiting;
    }
    if (parsed.asked && typeof parsed.asked === "object") {
      memory.asked = {
        name: Boolean(parsed.asked.name),
        lastName: Boolean(parsed.asked.lastName),
        phone: Boolean(parsed.asked.phone),
        slot: Boolean(parsed.asked.slot),
        phoneConfirm: Boolean(parsed.asked.phoneConfirm),
      };
    }
  } catch {
    return emptyBookingMemory(fromNumber);
  }
  return memory;
}

function isRealName(value) {
  const name = String(value || "").trim();
  if (!name) return false;
  if (/^\+?\d[\d\s().-]*$/.test(name)) return false;
  return !["voice caller", "caller", "customer", "unknown"].includes(name.toLowerCase());
}

function nameWords(name) {
  return String(name || "").trim().split(/\s+/).filter(Boolean);
}

/** "305-979-4934" for read-back; falls back to the raw number. */
function formatSpokenPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (local.length === 10) {
    return `${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}`;
  }
  return String(phone || "").trim();
}

function titleWords(text) {
  return String(text || "")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

function cleanSpokenName(raw) {
  const words = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z' -]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !NAME_STOP_WORDS.has(w) && w.length >= 2);
  if (!words.length || words.length > 3) return "";
  return titleWords(words.join(" "));
}

/** Name said on the call: "My name is Jane Doe", "I'm John", or a bare answer. */
function extractSpokenName(text, { expectName = false } = {}) {
  const src = String(text || "").trim();
  if (!src) return "";
  const named = src.match(
    /\b(?:my name is|name'?s|i'?m|i am)\s+([a-z][a-z' -]{1,40})/i
  );
  if (named) {
    const firstWord = String(named[1] || "").trim().split(/\s+/)[0].toLowerCase();
    if (!["looking", "interested", "calling", "want", "trying", "about", "here", "going"].includes(firstWord)) {
      const cleaned = cleanSpokenName(named[1]);
      if (cleaned) return cleaned;
    }
  }
  if (!expectName) return "";
  const bare = src.replace(/[.!?]+$/, "").trim();
  if (bare.length < 2 || bare.length > 40 || /\d/.test(bare)) return "";
  if (!/^[a-z][a-z' -]*$/i.test(bare)) return "";
  if (/\b(appointment|test|drive|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hours?|open|close|price|cost|much|car|civic|accord|camry|corolla|silverado|mustang|rav4|explorer|tahoe|wrangler|altima|rogue|elantra|sonata|tucson|outback|forester|jetta|what|when|where|which|how|are|your|you|do|does|can|could|would|there|any|looking|interested|calling|want|trying|going)\b/i.test(bare)) {
    return "";
  }
  if (/^(i'?m|i am|this is)\b/i.test(bare)) return "";
  return cleanSpokenName(bare);
}

function extractSpokenPhone(text) {
  const src = String(text || "");
  const formatted = src.match(/\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/);
  if (formatted) return normalizePhone(formatted[0]) || "";
  const bare = src.match(/\b\d{10}\b|\b1\d{10}\b/);
  if (bare) return normalizePhone(bare[0]) || "";
  return "";
}

function detectDayWord(text) {
  const match = String(text || "").match(DAY_WORD_RE);
  return match ? match[1].toLowerCase() : "";
}

function dayPhrase(dayWord) {
  const day = String(dayWord || "").trim().toLowerCase();
  if (!day || day === "today") return "today";
  if (day === "tomorrow") return "tomorrow";
  return `on ${day.charAt(0).toUpperCase()}${day.slice(1)}`;
}

/**
 * Pull name / phone / slot out of one caller utterance into memory, and
 * interpret answers to the pending last-name / phone-confirm questions.
 */
function collectBookingInfo(memory, text, timezone) {
  const changed = { name: false, phone: false, slot: false, day: false, confirm: false, confirmNo: false };
  const phoneBefore = memory.phone || "";

  let slotRaw = null;
  if (memory.dayWord && !detectDayWord(text)) {
    slotRaw = extractRequestedSlot(`${memory.dayWord} ${text}`, timezone);
  }
  if (!slotRaw) slotRaw = extractRequestedSlot(text, timezone);
  if (slotRaw && slotRaw.withinHours) {
    const next = { date: slotRaw.date, time: slotRaw.time, label: slotRaw.label };
    if (!memory.slot || memory.slot.label !== next.label) {
      memory.slot = next;
      changed.slot = true;
    }
    memory.dayWord = "";
  } else if (!slotRaw && !memory.slot) {
    const day = detectDayWord(text);
    if (day && day !== memory.dayWord) {
      memory.dayWord = day;
      changed.day = true;
    }
  }

  const spokenPhone = extractSpokenPhone(text);
  if (spokenPhone && spokenPhone !== memory.phone) {
    memory.phone = spokenPhone;
    changed.phone = true;
  }
  if (memory.awaiting === "phoneConfirm" && spokenPhone) {
    if (spokenPhone === phoneBefore && classifyConfirmation(text) === "yes") {
      memory.phoneConfirmed = true;
      memory.awaiting = null;
      changed.confirm = true;
    } else if (spokenPhone !== phoneBefore) {
      memory.phoneConfirmed = false;
    }
  }

  if (memory.awaiting === "lastName" && nameWords(memory.name).length === 1) {
    const cand = extractSpokenName(text, { expectName: true });
    if (cand && cand.toLowerCase() !== memory.name.toLowerCase()) {
      memory.name = nameWords(cand).length >= 2 ? cand : `${memory.name} ${cand}`;
      memory.awaiting = null;
      changed.name = true;
    }
  } else if (!memory.name) {
    // collectBookingInfo only runs in a booking context, so a bare
    // name-like answer counts even before the name question was asked.
    const name = extractSpokenName(text, { expectName: true });
    if (name) {
      memory.name = name;
      changed.name = true;
    }
  } else if (nameWords(memory.name).length === 1) {
    const cand = extractSpokenName(text, { expectName: true });
    if (cand && nameWords(cand).length >= 2) {
      memory.name = cand;
      changed.name = true;
    }
  }

  if (memory.awaiting === "phoneConfirm" && !changed.confirm) {
    const decision = classifyConfirmation(text);
    if (decision === "no") {
      memory.awaiting = null;
      changed.confirmNo = true;
    } else if (decision === "yes") {
      memory.phoneConfirmed = true;
      memory.awaiting = null;
      changed.confirm = true;
    }
  }

  return { changed, slotRaw };
}

async function saveLeadName(lead, name) {
  if (!lead?.id || !name || isRealName(lead.customerName)) return;
  try {
    await Lead.update(lead.id, { ...lead, customerName: name });
  } catch (err) {
    console.error("[VOICE] booking name save failed:", err.message);
  }
}

function phoneReadbackLine(memory) {
  const first = nameWords(memory.name)[0] || "";
  const who = first ? `, ${first}` : "";
  return `${memory.slot.label}${who}. Is ${formatSpokenPhone(memory.phone)} the best number for you?`;
}

/**
 * Stateful booking turn. `call` is the voice_calls row (lead_id, from_number,
 * booking_stage, booking_memory). Returns null when this turn is not booking,
 * otherwise { say, booked, memory, stage } — say may be null to fall through
 * to the Brain after silently collecting info. voiceEngine persists memory.
 * Booking is only created once slot + stated full name + confirmed phone exist.
 */
async function maybeBookVoiceAppointment(dealer, call, text) {
  if (!dealer?.id || !call?.lead_id) return null;
  const stage = String(call.booking_stage || "");
  const timezone0 = dealer.timezone || "America/New_York";
  const acceptsOffer =
    stage === "offered" &&
    (buyerAgrees(text) || Boolean(extractRequestedSlot(text, timezone0)));
  const inBooking = stage === "collecting" || acceptsOffer;
  if (!inBooking && !wantsAppointment(text)) return null;

  const leadId = call.lead_id;
  const timezone = dealer.timezone || "America/New_York";
  const memory = parseBookingMemory(call.booking_memory, call.from_number || "");

  const lead = await Lead.findById(leadId);
  // NOTE (Step F): a name already on the lead is NOT treated as collected —
  // the caller must still state their full name on this call.
  if (!memory.phone && lead?.customerPhone) {
    memory.phone = normalizePhone(lead.customerPhone) || memory.phone;
  }

  if (CANCEL_RE.test(String(text || ""))) {
    return {
      booked: false,
      cancelled: true,
      say: "No problem, I won't book that appointment. What else can I help with?",
      memory: emptyBookingMemory(call.from_number || ""),
      stage: null,
    };
  }

  const existing = await Appointment.findByLead(leadId);
  if (existing) {
    return {
      booked: true,
      alreadyBooked: true,
      say: `You already have a visit on ${existing.date} at ${existing.time}.`,
      memory,
      stage: "booked",
    };
  }

  const { changed, slotRaw } = collectBookingInfo(memory, text, timezone);
  const collectedNew =
    changed.name || changed.phone || changed.slot || changed.day || changed.confirm;

  if (changed.name) await saveLeadName(lead, memory.name);

  if (slotRaw && !slotRaw.withinHours) {
    memory.asked.slot = true;
    return {
      booked: false,
      say: `${slotRaw.label} is outside store hours. What other time works?`,
      memory,
      stage: "collecting",
    };
  }

  if (memory.slot && (await Appointment.slotTaken(dealer.id, memory.slot.date, memory.slot.time))) {
    const takenLabel = memory.slot.label;
    const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    memory.dayWord = dayNames[new Date(`${memory.slot.date}T12:00:00Z`).getUTCDay()] || "";
    memory.slot = null;
    memory.asked.slot = true;
    return {
      booked: false,
      say: `${takenLabel} is already taken. What other time works?`,
      memory,
      stage: "collecting",
    };
  }

  // Gate 1: day/time
  if (!memory.slot) {
    if (memory.asked.slot && !collectedNew) {
      return { booked: false, say: null, memory, stage: "collecting" };
    }
    memory.asked.slot = true;
    if (memory.dayWord) {
      return {
        booked: false,
        say: `What time works ${dayPhrase(memory.dayWord)}?`,
        memory,
        stage: "collecting",
      };
    }
    const openSlots = await listOpenSlots(dealer.id, timezone, 3);
    const hint = openSlots[0]?.label ? ` One open time is ${openSlots[0].label}.` : "";
    const thanks = memory.name ? `Thanks, ${nameWords(memory.name)[0]}. ` : "";
    return {
      booked: false,
      say: `${thanks}What day and time works for you?${hint}`,
      memory,
      stage: "collecting",
    };
  }

  // Gate 2: full name stated on this call
  const words = nameWords(memory.name).length;
  if (words === 0) {
    if (memory.asked.name && !collectedNew) {
      return { booked: false, say: null, memory, stage: "collecting" };
    }
    memory.asked.name = true;
    return {
      booked: false,
      say: `Perfect, ${memory.slot.label}. What's your full name?`,
      memory,
      stage: "collecting",
    };
  }
  if (words === 1 && !memory.asked.lastName) {
    memory.asked.lastName = true;
    memory.awaiting = "lastName";
    return {
      booked: false,
      say: `Thanks, ${memory.name}. And your last name?`,
      memory,
      stage: "collecting",
    };
  }
  if (words === 1 && memory.awaiting === "lastName" && !changed.name) {
    // Last name asked once and not given — accept the single name.
    memory.awaiting = null;
  }

  // Gate 3: a phone number to confirm
  if (!memory.phone) {
    if (memory.asked.phone && !collectedNew) {
      return { booked: false, say: null, memory, stage: "collecting" };
    }
    memory.asked.phone = true;
    return {
      booked: false,
      say: "What's the best phone number to reach you on?",
      memory,
      stage: "collecting",
    };
  }

  // Gate 4: phone number read back and confirmed
  if (!memory.phoneConfirmed) {
    if (changed.phone && !changed.confirm) {
      // Caller gave/corrected a number this turn — read that number back.
      memory.awaiting = "phoneConfirm";
      memory.asked.phoneConfirm = true;
      memory.phoneConfirmAsks += 1;
      return { booked: false, say: phoneReadbackLine(memory), memory, stage: "collecting" };
    }
    if (changed.confirmNo) {
      memory.asked.phone = true;
      return {
        booked: false,
        say: "No problem. What's the best number to reach you on?",
        memory,
        stage: "collecting",
      };
    }
    if (memory.awaiting === "phoneConfirm") {
      if (collectedNew) {
        memory.phoneConfirmAsks += 1;
        return { booked: false, say: phoneReadbackLine(memory), memory, stage: "collecting" };
      }
      if (memory.phoneConfirmAsks >= 3) {
        return { booked: false, say: null, memory, stage: "collecting" };
      }
      memory.phoneConfirmAsks += 1;
      return { booked: false, say: phoneReadbackLine(memory), memory, stage: "collecting" };
    }
    memory.awaiting = "phoneConfirm";
    memory.asked.phoneConfirm = true;
    memory.phoneConfirmAsks += 1;
    return { booked: false, say: phoneReadbackLine(memory), memory, stage: "collecting" };
  }

  const hostId = await findHost(dealer.id, lead?.salespersonId);
  if (!hostId) {
    return {
      booked: false,
      say: "I can hold that time. Our team will confirm it shortly.",
      memory,
      stage: "collecting",
    };
  }

  await Appointment.create({
    leadId,
    salespersonId: hostId,
    dealershipId: dealer.id,
    customerName: memory.name || lead?.customerName || lead?.customerPhone || "Voice caller",
    vehicle: lead?.vehicle || "",
    appointmentType: "Test Drive",
    date: memory.slot.date,
    time: memory.slot.time,
    timezone,
    notes: "Booked by phone",
    status: "SCHEDULED",
  });
  await Lead.updateSalesFacts(leadId, {
    status: "APPOINTMENT",
    timeline: `${memory.slot.date} ${memory.slot.time}`,
  });
  try {
    const { recordAppointmentOutcome } = require("./brain/outcomeFeedbackService");
    await recordAppointmentOutcome({
      dealershipId: dealer.id,
      leadId,
      buyerPath: lead?.buyerTier || "REGULAR",
      notes: `phone appointment ${memory.slot.date} ${memory.slot.time}`,
    });
  } catch (err) {
    console.error("[VOICE] appointment outcome log failed:", err.message);
  }

  memory.bookingConfirmed = true;
  memory.outcome = "booked_no_transfer";
  const first = nameWords(memory.name)[0] || "";
  const who = first ? `, ${first}` : "";
  return {
    booked: true,
    say: `You're all set for ${memory.slot.label}${who}! See you then.`,
    memory,
    stage: "booked",
  };
}

const PROPOSAL_RE =
  /\b(how about|would|does|do you want|want to|can you|could you|works? for you|come in|stop by|swing by|visit|test drive|see you)\b/i;
const HOURS_TALK_RE = /\b(open|close[sd]?|hours)\b/i;

/** A time the AI itself proposed ("How about tomorrow at 10 AM for a test drive?"). */
function proposedSlot(reply, timezone) {
  const src = String(reply || "");
  if (!DAY_WORD_RE.test(src) || !PROPOSAL_RE.test(src) || HOURS_TALK_RE.test(src)) return null;
  const slot = extractRequestedSlot(src, timezone);
  return slot && slot.withinHours ? slot : null;
}

function anySlotIn(reply, timezone) {
  const slot = extractRequestedSlot(String(reply || ""), timezone);
  return slot && slot.withinHours && DAY_WORD_RE.test(String(reply || "")) ? slot : null;
}

/**
 * Runs on every Brain voice reply.
 * - Reply claims "you're booked" but no appointment exists → replace it with the
 *   next booking question (day/time → full name → phone read-back).
 * - Reply proposes a time → remember it as an offer (stage "offered") so a
 *   "Sounds great" next turn enters the booking flow instead of the Brain.
 * Returns { say, memory, stage } or null (reply unchanged, offer cleared).
 */
async function guardVoiceReply(dealer, call, reply) {
  if (!dealer?.id || !call?.lead_id) return null;
  const timezone = dealer.timezone || "America/New_York";
  const memory = parseBookingMemory(call.booking_memory, call.from_number || "");

  if (claimsBooked(reply) && !(await Appointment.findByLead(call.lead_id))) {
    const slot = anySlotIn(reply, timezone);
    if (slot) memory.slot = { date: slot.date, time: slot.time, label: slot.label };
    if (!memory.slot) {
      memory.asked.slot = true;
      return {
        say: "Before I lock that in, what day and time works best for you?",
        memory,
        stage: "collecting",
        blocked: true,
      };
    }
    const next = await maybeBookVoiceAppointment(
      dealer,
      { ...call, booking_stage: "collecting", booking_memory: JSON.stringify(memory) },
      ""
    );
    if (next?.say) return { ...next, blocked: true };
    return {
      say: `Before I lock in ${memory.slot.label}, what's your full name?`,
      memory,
      stage: "collecting",
      blocked: true,
    };
  }

  const offer = proposedSlot(reply, timezone);
  if (offer && String(call.booking_stage || "") !== "collecting") {
    memory.slot = { date: offer.date, time: offer.time, label: offer.label };
    return { say: reply, memory, stage: "offered", blocked: false };
  }
  if (String(call.booking_stage || "") === "offered") {
    return { say: reply, memory, stage: null, blocked: false };
  }
  return null;
}

module.exports = {
  wantsAppointment,
  maybeBookVoiceAppointment,
  guardVoiceReply,
  proposedSlot,
  emptyBookingMemory,
  parseBookingMemory,
  collectBookingInfo,
  extractSpokenName,
  extractSpokenPhone,
  formatSpokenPhone,
  isRealName,
};
