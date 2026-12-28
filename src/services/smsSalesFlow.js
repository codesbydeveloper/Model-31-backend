const pool = require("../config/database");
const Lead = require("../models/Lead");
const Appointment = require("../models/Appointment");
const { partsInZone } = require("../utils/dealerClock");
const { loadDealerHours, dayWindow, slotWithinDealerHours, describeHours } = require("./dealerHours");

const OPEN_HOUR = 8;
const CLOSE_HOUR = 21;
const SUGGEST_HOURS = [10, 11, 14, 16, 18];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function pad(value) {
  return String(value).padStart(2, "0");
}

function addDays(year, month, day, count) {
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + count);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function weekdayName(year, month, day) {
  return ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][
    new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  ];
}

function formatTime(hour, minute = 0) {
  const ampm = hour >= 12 ? "PM" : "AM";
  let display = hour % 12;
  if (display === 0) display = 12;
  return `${display}:${pad(minute)} ${ampm}`;
}

/** With dealer hours: that weekday's real open/close (closed days never allowed). Without: legacy 8 AM–9 PM. */
function isWithinHours(hour, minute = 0, hours = null, weekdayIndex = null) {
  if (hours && weekdayIndex != null) {
    return slotWithinDealerHours(hours, weekdayIndex, hour, minute);
  }
  if (hour < OPEN_HOUR) return false;
  if (hour > CLOSE_HOUR) return false;
  if (hour === CLOSE_HOUR && minute > 0) return false;
  return true;
}

const HOUR_WORDS = {
  una: 1, uno: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5,
  seis: 6, six: 6, siete: 7, seven: 7, ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10,
  once: 11, eleven: 11, doce: 12, twelve: 12,
};
const MINUTE_WORDS = {
  "y media": 30, "y cuarto": 15, "en punto": 0, "y quince": 15, "y treinta": 30,
  thirty: 30, fifteen: 15, "forty-five": 45, "forty five": 45, "o'clock": 0,
};
const HOUR_WORD_RE = Object.keys(HOUR_WORDS).join("|");

/**
 * Spoken times → digits: "a las diez de la mañana" → "a las 10 am", "ten thirty in the evening" → "10:30 pm",
 * "4 de la tarde" → "4 pm", "mediodía" / "noon" → "12 pm".
 */
function normalizeSpokenTime(text) {
  let src = String(text || "");
  src = src.replace(/\b(?:al\s+)?mediod[ií]a\b|\bnoon\b/gi, "12 pm");
  const wordTime = new RegExp(
    `\\b(?:(a\\s+las?|at)\\s+)?(${HOUR_WORD_RE})(?:\\s+(y media|y cuarto|y quince|y treinta|en punto|thirty|fifteen|forty[- ]five|o'clock))?(?=\\s+(?:de la (?:ma[nñ]ana|tarde|noche)|in the (?:morning|afternoon|evening)|tonight|a\\.?m\\.?|p\\.?m\\.?)\\b|\\s*$|[\\s,.!?])`,
    "giu"
  );
  src = src.replace(wordTime, (match, lead, word, minutes, offset, whole) => {
    if (!lead && !minutes) {
      const after = whole.slice(offset + match.length);
      if (!/^\s+(?:de la (?:ma[nñ]ana|tarde|noche)|in the (?:morning|afternoon|evening)|a\.?m\.?|p\.?m\.?)/iu.test(after)) {
        return match;
      }
    }
    const hour = HOUR_WORDS[String(word).toLowerCase()];
    const mins = minutes ? MINUTE_WORDS[String(minutes).toLowerCase().replace(/\s+/g, " ")] ?? 0 : 0;
    const clock = mins ? `${hour}:${pad(mins)}` : `${hour}`;
    return `${lead ? `${lead} ` : ""}${clock}`;
  });
  return src
    .replace(/\b(\d{1,2}(?::\d{2})?)\s+(?:de la ma[nñ]ana|in the morning)\b/giu, "$1 am")
    .replace(/\b(\d{1,2}(?::\d{2})?)\s+(?:de la (?:tarde|noche)|in the (?:afternoon|evening)|tonight)\b/giu, "$1 pm");
}

function parseClock(raw) {
  const src = normalizeSpokenTime(String(raw || "").replace(/[’‘]/g, "'"));
  // An explicit time ("at 5", "5 PM", "5:30") wins over other numbers in the sentence ("on I-95").
  const explicit = src.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?![\p{L}])/iu) ||
    src.match(/(?:\b(?:at|around|by|a las?|sobre las?)\s+)(\d{1,2})(?::(\d{2}))?()\b(?![\d,]|\s*(?:k\b|miles|millas|thousand|mil\b|dollars|%|percent))/i) ||
    src.match(/\b(\d{1,2}):(\d{2})()\b/) ||
    src.match(/\b(\d{1,2})()()\s*o'?clock\b/i);
  const match = explicit || src.match(
    /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\b/i
  );
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const period = String(match[3] || "").toLowerCase().replace(/\./g, "");
  if (period.startsWith("p") && hour < 12) hour += 12;
  if (period.startsWith("a") && hour === 12) hour = 0;
  if (!period && hour <= 7) hour += 12;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute, time: formatTime(hour, minute) };
}

function dateKey(year, month, day) {
  return `${year}-${pad(month)}-${pad(day)}`;
}

function slotLabel(slot) {
  return `${slot.weekday} at ${slot.time} (${slot.date})`;
}

function suggestHoursFor(hours, weekdayIndex) {
  const win = dayWindow(hours, weekdayIndex);
  if (!win) return [];
  const picks = SUGGEST_HOURS.filter((hour) => slotWithinDealerHours(hours, weekdayIndex, hour, 0));
  if (picks.length) return picks;
  const openHour = Math.ceil(win.open / 60);
  return openHour * 60 < win.close ? [openHour] : [];
}

async function listOpenSlots(dealershipId, timeZone, limit = 8, hoursOverride = null) {
  const hours = hoursOverride || (await loadDealerHours(dealershipId)).hours;
  const now = partsInZone(new Date(), timeZone);
  const slots = [];
  let year = now.year;
  let month = now.month;
  let day = now.day;
  for (let i = 0; i < 10 && slots.length < limit; i += 1) {
    const weekdayIndex = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    for (const hour of suggestHoursFor(hours, weekdayIndex)) {
      if (i === 0 && (hour < now.hour || (hour === now.hour && now.minute >= 0))) {
        continue;
      }
      const date = dateKey(year, month, day);
      const time = formatTime(hour, 0);
      if (await Appointment.slotTaken(dealershipId, date, time)) continue;
      slots.push({
        date,
        time,
        hour,
        weekday: weekdayName(year, month, day),
        label: `${weekdayName(year, month, day)} at ${time}`,
        labelEs: spanishSlotLabel(weekdayIndex, hour, 0),
      });
      if (slots.length >= limit) break;
    }
    ({ year, month, day } = addDays(year, month, day, 1));
  }
  return slots;
}

const ES_WEEKDAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

function resolveDay(text, timeZone) {
  const now = partsInZone(new Date(), timeZone);
  const raw = String(text || "").toLowerCase();
  if (/\btoday\b/.test(raw) || /(?:^|[^\p{L}])hoy(?=$|[^\p{L}])/iu.test(raw)) {
    return { year: now.year, month: now.month, day: now.day };
  }
  // "de la mañana" / "esta mañana" are times of day; any other "mañana" means tomorrow.
  const dayWords = raw.replace(/(?:(?:de|por|en)\s+)?(?:la|esta)\s+ma[nñ]ana/giu, " ");
  if (/(?:^|[^\p{L}])pasado\s+ma[nñ]ana(?=$|[^\p{L}])|\bday after tomorrow\b/iu.test(dayWords)) {
    return addDays(now.year, now.month, now.day, 2);
  }
  if (/\btomorrow\b/.test(raw) || /(?:^|[^\p{L}])ma[nñ]ana(?=$|[^\p{L}])/iu.test(dayWords)) {
    return addDays(now.year, now.month, now.day, 1);
  }
  const folded = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  for (let i = 0; i < WEEKDAYS.length; i += 1) {
    const en = new RegExp(`\\b${WEEKDAYS[i]}\\b`);
    const esName = ES_WEEKDAYS[i].normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const es = new RegExp(`(?:^|[^\\p{L}])${esName}s?(?=$|[^\\p{L}])`, "iu");
    if (!en.test(raw) && !es.test(folded)) continue;
    let year = now.year;
    let month = now.month;
    let day = now.day;
    for (let step = 0; step < 8; step += 1) {
      const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
      if (wd === i) return { year, month, day };
      ({ year, month, day } = addDays(year, month, day, 1));
    }
  }
  return null;
}

function extractRequestedSlot(text, timeZone, hours = null) {
  const clock = parseClock(text);
  if (!clock) return null;
  const day = resolveDay(text, timeZone) || partsInZone(new Date(), timeZone);
  const now = partsInZone(new Date(), timeZone);
  let year = day.year;
  let month = day.month;
  let d = day.day;
  const sameDay = year === now.year && month === now.month && d === now.day;
  if (
    sameDay &&
    (clock.hour < now.hour || (clock.hour === now.hour && clock.minute <= now.minute))
  ) {
    const namedDay = WEEKDAYS.some((name) => new RegExp(`\\b${name}\\b`, "i").test(text));
    ({ year, month, day: d } = addDays(year, month, d, namedDay ? 7 : 1));
  }
  const weekday = weekdayName(year, month, d);
  const slot = {
    date: dateKey(year, month, d),
    time: clock.time,
    hour: clock.hour,
    minute: clock.minute,
    weekday,
    label: `${weekday} at ${clock.time}`,
    labelEs: spanishSlotLabel(new Date(Date.UTC(year, month - 1, d)).getUTCDay(), clock.hour, clock.minute),
  };
  slot.withinHours = isWithinHours(
    clock.hour,
    clock.minute,
    hours,
    hours ? new Date(Date.UTC(year, month - 1, d)).getUTCDay() : null
  );
  return slot;
}

const ES_HOUR_NAMES = ["doce", "una", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once"];

/** "el jueves a las diez de la mañana", "el sábado a la una y media de la tarde". */
function spanishSlotLabel(weekdayIndex, hour, minute = 0) {
  const h12 = hour % 12;
  const article = h12 === 1 ? "a la" : "a las";
  const mins = minute === 30 ? " y media" : minute === 15 ? " y cuarto"
    : minute ? ` y ${require("./voiceSpanish").numberToSpanish(minute)}` : "";
  const part = hour < 12 ? "de la mañana" : hour < 19 ? "de la tarde" : "de la noche";
  const dayName = ES_WEEKDAYS[weekdayIndex] || "";
  return `${dayName ? `el ${dayName} ` : ""}${article} ${ES_HOUR_NAMES[h12]}${mins} ${part}`;
}

/** Spanish label for a { date: "YYYY-MM-DD", time: "10:00 AM" } slot. */
function spanishLabelForSlot(slot) {
  if (!slot?.date || !slot?.time) return "";
  const [y, m, d] = String(slot.date).split("-").map(Number);
  const clock = parseClock(slot.time);
  if (!y || !clock) return "";
  return spanishSlotLabel(new Date(Date.UTC(y, m - 1, d)).getUTCDay(), clock.hour, clock.minute);
}

function parseOfferedSlot(timeline) {
  const match = String(timeline || "").match(
    /(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2}\s*(?:AM|PM))/i
  );
  if (!match) return null;
  const clock = parseClock(match[2]);
  if (!clock) return null;
  return { date: match[1], time: clock.time };
}

function parseSlotFromReply(text, timeZone, hours = null) {
  return extractRequestedSlot(text, timeZone, hours);
}

const { buyerAgrees } = require("./bookingGuard");

function isAffirmative(text) {
  const src = String(text || "").trim();
  if (!src) return false;
  if (buyerAgrees(src)) return true;
  const word = src.toLowerCase().replace(/[.!?]/g, "");
  return /^(k|confirmed)$/i.test(word);
}

function extractBudget(text) {
  const match = String(text || "").match(
    /\$?\s*([1-9]\d{2,4})\s*(?:\/\s*mo(?:nth)?|a\s*month|per\s*month)/i
  );
  return match ? `$${match[1]}/month` : "";
}

function extractTradeIn(text) {
  const raw = String(text || "");
  if (
    /\bno\b.{0,20}trade|\bno trade|don'?t have a trade|do not have a trade|without a trade/i.test(
      raw
    )
  ) {
    return "none";
  }
  if (
    /available|in stock|do you have|how much|what(?:'s| is) the price/i.test(raw) &&
    !/trade/i.test(raw)
  ) {
    return "";
  }
  const yearModel = raw.match(
    /\b((?:19|20)\d{2})\s+([A-Za-z][A-Za-z0-9\-]+(?:\s+[A-Za-z][A-Za-z0-9\-]+)?)/
  );
  if (yearModel) return `${yearModel[1]} ${yearModel[2]}`.trim();
  return "";
}

function extractVehicle(text) {
  const match = String(text || "").match(
    /\b((?:honda|toyota|ford|chevrolet|chevy|bmw|mercedes|nissan|kia|hyundai|mazda|jeep|ram|gmc|audi|lexus|volkswagen|vw|subaru|dodge|chrysler)\s+[a-z0-9\-]+)/i
  );
  return match ? match[1].replace(/\b\w/g, (ch) => ch.toUpperCase()) : "";
}

async function findHost(dealershipId, preferredId) {
  if (preferredId) return preferredId;
  const [rows] = await pool.query(
    `SELECT id FROM users
     WHERE dealership_id = ?
     ORDER BY
       CASE
         WHEN role = 'Salesperson' AND status = 'Active' THEN 1
         WHEN role = 'Salesperson' THEN 2
         WHEN role IN ('Dealership Admin', 'Dealership Manager', 'BDC Manager') THEN 3
         ELSE 4
       END,
       created_at ASC
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0]?.id || null;
}

function nameHelpers() {
  // Lazy: voiceAppointmentService requires this module.
  const { isRealName, extractSpokenName } = require("./voiceAppointmentService");
  return { isRealName, extractSpokenName };
}

async function lastAiAskedName(leadId) {
  const [rows] = await pool.query(
    `SELECT message FROM conversation_messages
     WHERE lead_id = ? AND sender_type = 'AI'
     ORDER BY created_at DESC
     LIMIT 1`,
    [leadId]
  );
  return /full name|your name|nombre/i.test(String(rows[0]?.message || ""));
}

async function bookOfferedSlot({ dealershipId, timezone, lead, leadId, offered, hostId, patch }) {
  const appointment = await Appointment.create({
    leadId,
    salespersonId: hostId,
    dealershipId,
    customerName: lead.customerName || lead.customerPhone || "Customer",
    vehicle: lead.vehicle || "",
    appointmentType: "Test Drive",
    date: offered.date,
    time: offered.time,
    timezone,
    notes: "Booked by SMS",
    status: "SCHEDULED",
  });
  const updated = await Lead.updateSalesFacts(leadId, {
    ...patch,
    status: "APPOINTMENT",
    timeline: `${offered.date} ${offered.time}`,
  });
  try {
    const { recordAppointmentOutcome } = require("./brain/outcomeFeedbackService");
    await recordAppointmentOutcome({
      dealershipId,
      leadId,
      buyerPath: updated.buyerTier || "REGULAR",
      notes: `appointment ${offered.date} ${offered.time}`,
    });
  } catch (err) {
    console.error("[BRAIN] appointment outcome log failed:", err.message);
  }
  return { appointment, lead: updated };
}

async function prepareSmsSalesTurn({ dealershipId, timezone, leadId, text }) {
  const dealerHours = (await loadDealerHours(dealershipId)).hours;
  const hours = `${describeHours(dealerHours)} (dealer time, ${timezone || "America/New_York"}).`;
  const openSlots = leadId ? await listOpenSlots(dealershipId, timezone, 8, dealerHours) : [];
  if (!leadId) {
    return { hours, openSlots, offered: null, booked: false };
  }

  let lead = await Lead.findById(leadId);
  if (!lead) return { hours, openSlots, offered: null, booked: false };

  const tradeIn = extractTradeIn(text);
  const budget = extractBudget(text);
  const vehicle = extractVehicle(text);
  const patch = {};
  if (tradeIn && !lead.tradeIn) patch.tradeIn = tradeIn;
  if (budget && !lead.budget) patch.budget = budget;
  if (vehicle && !lead.vehicle) patch.vehicle = vehicle;

  const existingAppt = await Appointment.findByLead(leadId);
  if (existingAppt) {
    if (Object.keys(patch).length) lead = await Lead.updateSalesFacts(leadId, patch);
    return {
      hours,
      openSlots,
      tradeIn: lead.tradeIn || "",
      budget: lead.budget || "",
      vehicle: lead.vehicle || "",
      offered: {
        date: existingAppt.date,
        time: existingAppt.time,
        label: `${existingAppt.date} at ${existingAppt.time}`,
      },
      booked: true,
    };
  }

  const { isRealName, extractSpokenName } = nameHelpers();
  const offeredNow = parseOfferedSlot(lead.timeline);

  // Buyer answering our "full name" question for an agreed time → save name, then book.
  const statedName = /(?:^|[^\p{L}])(?:my (?:full )?name is|full name is|name'?s|me llamo|mi nombre (?:completo )?es)\s/iu.test(String(text || ""));
  const askedName = offeredNow && !isRealName(lead.customerName) && (await lastAiAskedName(leadId));
  const namesWhileAgreeing = statedName && (isAffirmative(text) || /\b(confirm|book|lock|schedule|agend|confirm)/i.test(text));
  if (offeredNow && !isRealName(lead.customerName) && (askedName || namesWhileAgreeing)) {
    const spokenName = extractSpokenName(text, { expectName: Boolean(askedName) });
    const hostId = spokenName ? await findHost(dealershipId, lead.salespersonId) : null;
    if (spokenName && hostId) {
      await Lead.update(leadId, { ...lead, customerName: spokenName });
      lead = await Lead.findById(leadId);
      const done = await bookOfferedSlot({
        dealershipId, timezone, lead, leadId, offered: offeredNow, hostId, patch,
      });
      lead = done.lead;
      return {
        hours,
        openSlots,
        tradeIn: lead.tradeIn || "",
        budget: lead.budget || "",
        vehicle: lead.vehicle || "",
        offered: {
          date: done.appointment.date,
          time: done.appointment.time,
          label: `${offeredNow.date} at ${offeredNow.time}`,
        },
        booked: true,
      };
    }
  }

  if (isAffirmative(text)) {
    const named = extractRequestedSlot(text, timezone, dealerHours);
    const offered =
      parseOfferedSlot(lead.timeline) || (named?.withinHours ? { date: named.date, time: named.time } : null);
    const hostId = await findHost(dealershipId, lead.salespersonId);
    if (offered && hostId && statedName && !isRealName(lead.customerName)) {
      const spokenName = extractSpokenName(text);
      if (spokenName) {
        await Lead.update(leadId, { ...lead, customerName: spokenName });
        lead = await Lead.findById(leadId);
      }
    }
    if (offered && hostId && !isRealName(lead.customerName)) {
      // Booking rule: never book without the buyer's full name.
      lead = await Lead.updateSalesFacts(leadId, { ...patch, timeline: `${offered.date} ${offered.time}` });
      return {
        hours,
        openSlots,
        tradeIn: lead.tradeIn || "",
        budget: lead.budget || "",
        vehicle: lead.vehicle || "",
        offered: { ...offered, label: `${offered.date} at ${offered.time}` },
        needsName: true,
        booked: false,
      };
    }
    if (offered && hostId) {
      const done = await bookOfferedSlot({
        dealershipId, timezone, lead, leadId, offered, hostId, patch,
      });
      const appointment = done.appointment;
      lead = done.lead;
      return {
        hours,
        openSlots,
        tradeIn: lead.tradeIn || "",
        budget: lead.budget || "",
        vehicle: lead.vehicle || "",
        offered: {
          date: appointment.date,
          time: appointment.time,
          label: `${offered.date} at ${offered.time}`,
        },
        booked: true,
      };
    }
  }

  const requested = extractRequestedSlot(text, timezone, dealerHours);
  let closedRequest = null;
  if (requested && !isAffirmative(text)) {
    if (!requested.withinHours) {
      closedRequest = requested;
    } else {
      patch.timeline = `${requested.date} ${requested.time}`;
      // Buyer proposed an open day + time ("¿Puedo ir el sábado a las 11?"): same gates as agreeing to one.
      const declines = /\b(can'?t|cannot|won'?t|not|no puedo|no podr[eé]|no me queda)\b/i.test(text);
      const hostId = declines ? null : await findHost(dealershipId, lead.salespersonId);
      if (hostId) {
        lead = await Lead.updateSalesFacts(leadId, patch);
        const proposed = { date: requested.date, time: requested.time };
        if (statedName && !isRealName(lead.customerName)) {
          const spokenName = extractSpokenName(text);
          if (spokenName) {
            await Lead.update(leadId, { ...lead, customerName: spokenName });
            lead = await Lead.findById(leadId);
          }
        }
        if (!isRealName(lead.customerName)) {
          return {
            hours,
            openSlots,
            tradeIn: lead.tradeIn || "",
            budget: lead.budget || "",
            vehicle: lead.vehicle || "",
            offered: { ...proposed, label: `${proposed.date} at ${proposed.time}` },
            needsName: true,
            booked: false,
          };
        }
        const done = await bookOfferedSlot({
          dealershipId, timezone, lead, leadId, offered: proposed, hostId, patch: {},
        });
        lead = done.lead;
        return {
          hours,
          openSlots,
          tradeIn: lead.tradeIn || "",
          budget: lead.budget || "",
          vehicle: lead.vehicle || "",
          offered: {
            date: done.appointment.date,
            time: done.appointment.time,
            label: `${proposed.date} at ${proposed.time}`,
          },
          booked: true,
        };
      }
    }
  }

  const canOffer = Boolean(lead.tradeIn || patch.tradeIn);
  if (Object.keys(patch).length) {
    lead = await Lead.updateSalesFacts(leadId, patch);
  }

  const offered = parseOfferedSlot(lead.timeline);

  return {
    hours,
    openSlots,
    tradeIn: lead.tradeIn || "",
    budget: lead.budget || "",
    vehicle: lead.vehicle || "",
    offered: offered
      ? { ...offered, label: `${offered.date} at ${offered.time}` }
      : null,
    closedRequest,
    booked: false,
    readyToOffer: canOffer,
  };
}

async function rememberOfferedFromReply(leadId, reply, timeZone, hours = null) {
  if (!leadId || !reply) return;
  let dealerHours = hours;
  if (!dealerHours) {
    const [rows] = await pool.query(`SELECT dealership_id FROM leads WHERE id = ? LIMIT 1`, [leadId]);
    dealerHours = (await loadDealerHours(rows[0]?.dealership_id)).hours;
  }
  const slot = parseSlotFromReply(reply, timeZone, dealerHours);
  if (!slot || !slot.withinHours) return;
  await Lead.updateSalesFacts(leadId, {
    timeline: `${slot.date} ${slot.time}`,
  });
}

function salesPromptBlock(sales, language = "en") {
  if (!sales) return "";
  const lines = [
    `Store hours: ${sales.hours}`,
    "Pick a visit time with your own judgment. Any time during open hours is allowed. Do not always say Saturday at 11 AM. That was only an example.",
    "Only state or offer times inside these store hours. Never offer a closed day or a time outside them, and never invent other opening or closing times.",
  ];
  if (sales.openSlots?.length) {
    lines.push(
      `Open times you may choose from: ${sales.openSlots.map((slot) => slot.label).join("; ")}.`
    );
  }
  if (sales.vehicle) lines.push(`Vehicle interest: ${sales.vehicle}`);
  lines.push(`Trade-in on file: ${sales.tradeIn || "(none yet)"}`);
  lines.push(`Budget on file: ${sales.budget || "(none yet)"}`);
  if (sales.closedRequest) {
    lines.push(
      `Customer asked for ${sales.closedRequest.label}, which is outside store hours. Say the store is closed then and offer one open time instead.`
    );
  }
  if (sales.needsName && sales.offered) {
    lines.push(
      `The customer agreed to ${sales.offered.label}, but it is NOT booked yet. Do not say they are booked, set, reserved, or scheduled (in any language). Ask for their full name so you can lock it in, ${language === "es" ? 'in Spanish ("¿Me comparte su nombre completo para apartar la cita?")' : 'in English ("Can I get your full name to lock that in?")'}.`
    );
  } else if (sales.booked && sales.offered) {
    const { HERE_ARRIVAL_BRAIN_RULE, HERE_ARRIVAL_LOCK_TEXT } = require("./hereArrivalLock");
    lines.push(`BOOKED: ${sales.offered.label}. Confirm this time. Do not offer another time.`);
    lines.push(HERE_ARRIVAL_BRAIN_RULE);
    lines.push(`Include this exact sentence in your confirmation: ${HERE_ARRIVAL_LOCK_TEXT}`);
  } else if (sales.offered) {
    lines.push(`If they already agreed to a time, keep ${sales.offered.label}.`);
  }
  if (sales.readyToOffer && !sales.booked && !sales.needsName) {
    lines.push("Trade-in is answered. Suggest one open visit time now.");
  }
  return lines.join("\n");
}

module.exports = {
  OPEN_HOUR,
  CLOSE_HOUR,
  prepareSmsSalesTurn,
  rememberOfferedFromReply,
  salesPromptBlock,
  slotLabel,
  listOpenSlots,
  extractRequestedSlot,
  normalizeSpokenTime,
  spanishSlotLabel,
  spanishLabelForSlot,
  isWithinHours,
  findHost,
};
