/**
 * STEP 7 phone appointment booking.
 * A booked phone appointment is saved on the lead for the later showroom visit.
 */
const Appointment = require("../models/Appointment");
const Lead = require("../models/Lead");
const {
  extractRequestedSlot,
  findHost,
  listOpenSlots,
} = require("./smsSalesFlow");

function wantsAppointment(text) {
  const blob = String(text || "").toLowerCase();
  if (!blob) return false;
  return (
    /\b(appointment|test drive|come in|visit|book|schedule)\b/.test(blob) ||
    (/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(blob) &&
      /\b\d{1,2}(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)?\b/.test(blob))
  );
}

async function maybeBookVoiceAppointment(dealer, leadId, text) {
  if (!dealer?.id || !leadId || !wantsAppointment(text)) return null;

  const timezone = dealer.timezone || "America/New_York";
  const existing = await Appointment.findByLead(leadId);
  if (existing) {
    return {
      booked: true,
      alreadyBooked: true,
      say: `You already have a visit on ${existing.date} at ${existing.time}.`,
    };
  }

  const requested = extractRequestedSlot(text, timezone);
  if (!requested) {
    const openSlots = await listOpenSlots(dealer.id, timezone, 3);
    const hint = openSlots[0]?.label ? ` One open time is ${openSlots[0].label}.` : "";
    return {
      booked: false,
      say: `What day and time works for you?${hint}`,
    };
  }
  if (!requested.withinHours) {
    return {
      booked: false,
      say: `${requested.label} is outside store hours. What other time works?`,
    };
  }
  if (await Appointment.slotTaken(dealer.id, requested.date, requested.time)) {
    return {
      booked: false,
      say: `${requested.label} is already taken. What other time works?`,
    };
  }

  const lead = await Lead.findById(leadId);
  const hostId = await findHost(dealer.id, lead?.salespersonId);
  if (!hostId) {
    return {
      booked: false,
      say: "I can hold that time. Our team will confirm it shortly.",
    };
  }

  await Appointment.create({
    leadId,
    salespersonId: hostId,
    dealershipId: dealer.id,
    customerName: lead?.customerName || lead?.customerPhone || "Voice caller",
    vehicle: lead?.vehicle || "",
    appointmentType: "Test Drive",
    date: requested.date,
    time: requested.time,
    timezone,
    notes: "Booked by phone",
    status: "SCHEDULED",
  });
  await Lead.updateSalesFacts(leadId, {
    status: "APPOINTMENT",
    timeline: `${requested.date} ${requested.time}`,
  });
  try {
    const { recordAppointmentOutcome } = require("./brain/outcomeFeedbackService");
    await recordAppointmentOutcome({
      dealershipId: dealer.id,
      leadId,
      buyerPath: lead?.buyerTier || "REGULAR",
      notes: `phone appointment ${requested.date} ${requested.time}`,
    });
  } catch (err) {
    console.error("[VOICE] appointment outcome log failed:", err.message);
  }

  return {
    booked: true,
    say: `You are booked for ${requested.label}. See you then.`,
  };
}

module.exports = {
  wantsAppointment,
  maybeBookVoiceAppointment,
};
