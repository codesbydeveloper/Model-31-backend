const Appointment = require("../models/Appointment");
const Lead = require("../models/Lead");
const { emailManager } = require("./emailManagerService");
const { pushCrmAdfHandoff } = require("./crmAdfService");
const {
  listOpenSlots,
  extractRequestedSlot,
  isWithinHours,
  findHost,
} = require("./smsSalesFlow");
const { loadDealerHours, describeHours } = require("./dealerHours");

function wantsAppointment(mail, fields = {}) {
  if (String(fields.appointment || "").trim()) return true;
  const blob = `${mail?.subject || ""} ${mail?.text || ""}`.toLowerCase();
  return (
    blob.includes("appointment") ||
    blob.includes("test drive") ||
    blob.includes("come in") ||
    blob.includes("visit") ||
    blob.includes("book") ||
    blob.includes("schedule") ||
    /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today)\b/.test(blob)
  );
}

function parseClockLabel(raw) {
  const match = String(raw || "").match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\b/i);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const period = String(match[3] || "").toLowerCase().replace(/\./g, "");
  if (period.startsWith("p") && hour < 12) hour += 12;
  if (period.startsWith("a") && hour === 12) hour = 0;
  if (!period && hour <= 7) hour += 12;
  if (hour > 23 || minute > 59) return null;
  const ampm = hour >= 12 ? "PM" : "AM";
  let display = hour % 12;
  if (display === 0) display = 12;
  const time = `${display}:${String(minute).padStart(2, "0")} ${ampm}`;
  return { hour, minute, time };
}

function parseAiSlot(raw, hours) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const match = text.match(/(\d{4}-\d{2}-\d{2}).{0,16}?(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)/i);
  if (!match) return null;
  const clock = parseClockLabel(match[2]);
  if (!clock) return null;
  const [y, m, d] = match[1].split("-").map(Number);
  return {
    date: match[1],
    time: clock.time,
    hour: clock.hour,
    minute: clock.minute,
    label: `${match[1]} at ${clock.time}`,
    withinHours: isWithinHours(clock.hour, clock.minute, hours, new Date(Date.UTC(y, m - 1, d)).getUTCDay()),
  };
}

async function bookEmailAppointment({
  dealer,
  leadId,
  mail,
  fields = {},
  askModel,
}) {
  const timezone = dealer.timezone || "America/New_York";
  const { hours } = await loadDealerHours(dealer.id);
  const openSlots = await listOpenSlots(dealer.id, timezone, 8, hours);
  const requested =
    extractRequestedSlot(`${fields.appointment || ""} ${mail.text || ""} ${mail.subject || ""}`, timezone, hours) ||
    parseAiSlot(fields.appointment, hours);

  const existing = leadId ? await Appointment.findByLead(leadId) : null;
  if (existing) {
    return {
      handled: true,
      booked: true,
      alreadyBooked: true,
      date: existing.date,
      time: existing.time,
      label: `${existing.date} at ${existing.time}`,
      alternatives: openSlots,
      prompt: `Customer already has an appointment on ${existing.date} at ${existing.time}. Confirm that booking and ask if they want to change it. Available other times: ${openSlots.map((s) => s.label).join("; ") || "none right now"}.`,
    };
  }

  if (!requested) {
    return {
      handled: true,
      booked: false,
      needsTime: true,
      alternatives: openSlots,
      prompt: `Customer wants an appointment but did not give a clear date/time. Ask for one specific open time. Available times: ${openSlots.map((s) => s.label).join("; ") || "none right now"}.`,
    };
  }

  if (!requested.withinHours) {
    return {
      handled: true,
      booked: false,
      outsideHours: true,
      requested,
      alternatives: openSlots,
      prompt: `Customer asked for ${requested.label}, which is outside store hours (${describeHours(hours)}). Do not book it. Offer one of these open times instead: ${openSlots.map((s) => s.label).join("; ") || "none right now"}.`,
    };
  }

  const taken = await Appointment.slotTaken(dealer.id, requested.date, requested.time);
  if (taken) {
    return {
      handled: true,
      booked: false,
      conflict: true,
      requested,
      alternatives: openSlots,
      prompt: `Customer asked for ${requested.label}, but that slot is already booked. Tell them it is taken and offer these free times: ${openSlots.map((s) => s.label).join("; ") || "none right now"}. Ask which one works.`,
    };
  }

  const hostId = await findHost(dealer.id, null);
  if (!hostId) {
    return {
      handled: true,
      booked: false,
      noHost: true,
      requested,
      alternatives: openSlots,
      prompt: `Customer asked for ${requested.label}. The slot looks free, but no staff host is assigned yet. Tell them a manager will confirm shortly, and mention these open times: ${openSlots.map((s) => s.label).join("; ") || requested.label}.`,
    };
  }

  const lead = leadId ? await Lead.findById(leadId) : null;
  const appointment = await Appointment.create({
    leadId: leadId || null,
    salespersonId: hostId,
    dealershipId: dealer.id,
    customerName:
      fields.name ||
      lead?.customerName ||
      fields.email ||
      "Email customer",
    vehicle: fields.vehicle || lead?.vehicle || "",
    appointmentType: "Test Drive",
    date: requested.date,
    time: requested.time,
    timezone: dealer.timezone || "America/New_York",
    notes: `Booked by email: ${String(mail.subject || "").slice(0, 120)}`,
    status: "SCHEDULED",
  });

  if (leadId) {
    await Lead.updateSalesFacts(leadId, {
      status: "APPOINTMENT",
      timeline: `${requested.date} ${requested.time}`,
      vehicle: fields.vehicle || lead?.vehicle || undefined,
    });
  }

  await emailManager(dealer, "appointment", {
    name: appointment.customerName,
    phone: fields.phone || lead?.customerPhone || "",
    email: fields.email || lead?.customerEmail || "",
    vehicle: appointment.vehicle || "",
    appointment: `${appointment.date} at ${appointment.time}`,
    source: "Email",
  });

  try {
    const freshLead = leadId ? await Lead.findById(leadId) : lead;
    await pushCrmAdfHandoff({
      dealer,
      lead: freshLead || {
        customerName: appointment.customerName,
        customerPhone: fields.phone || "",
        customerEmail: fields.email || "",
        vehicle: appointment.vehicle || "",
        providerSource: "",
        providerLeadId: "",
      },
      event: "appointment_booked",
      dealSheet: [
        `Name: ${appointment.customerName}`,
        `Vehicle: ${appointment.vehicle || "not captured"}`,
        `Appointment: ${appointment.date} at ${appointment.time}`,
        `Notes: Booked by email`,
      ].join("\n"),
      vehicle: appointment.vehicle || "",
    });
  } catch (err) {
    console.error("[EMAIL] CRM ADF handoff failed:", err.message);
  }

  return {
    handled: true,
    booked: true,
    appointment,
    date: appointment.date,
    time: appointment.time,
    label: `${appointment.date} at ${appointment.time}`,
    alternatives: openSlots,
    prompt: (() => {
      const { HERE_ARRIVAL_BRAIN_RULE, HERE_ARRIVAL_LOCK_TEXT } = require("./hereArrivalLock");
      return (
        `BOOKED: confirm the appointment for ${appointment.date} at ${appointment.time}. ` +
        `Keep it short and clear. Do not invent another time. ${HERE_ARRIVAL_BRAIN_RULE} ` +
        `Include this exact sentence: ${HERE_ARRIVAL_LOCK_TEXT}`
      );
    })(),
  };
}

module.exports = { wantsAppointment, bookEmailAppointment };
