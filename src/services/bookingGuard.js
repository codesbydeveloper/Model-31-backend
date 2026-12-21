/**
 * Code-level booking guard (Voice + SMS).
 * The AI may never tell a buyer they are booked unless an appointment row exists.
 */
const Appointment = require("../models/Appointment");

const BOOKED_CLAIM_RE =
  /\b(you'?re (all )?(set|booked|scheduled|confirmed)|you are (all )?(set|booked|scheduled|confirmed)|we('ve| have) (got )?you (down|scheduled|booked|set|confirmed)|(i'?ve|i have|we'?ve|we have) (booked|scheduled|confirmed) (you|your)|your (appointment|visit|test drive) is (booked|scheduled|confirmed|set)|see you (then|tomorrow|today|on \w+))\b/i;

const AGREE_RE =
  /\b(yes|yeah|yep|yup|sure|ok|okay|sounds (good|great|perfect)|that works|works for me|perfect|great|let'?s do it|book it|that'?s fine|deal)\b/i;
const DECLINE_RE = /\b(no|nope|nah|not (now|today|really)|can'?t|cannot|busy)\b/i;

function claimsBooked(text) {
  return BOOKED_CLAIM_RE.test(String(text || ""));
}

function buyerAgrees(text) {
  const src = String(text || "");
  return AGREE_RE.test(src) && !DECLINE_RE.test(src);
}

async function hasAppointment(leadId) {
  if (!leadId) return false;
  try {
    return Boolean(await Appointment.findByLead(leadId));
  } catch {
    return false;
  }
}

/** True when the reply claims a booking that does not exist in MySQL. */
async function isFalseBookingClaim(leadId, reply) {
  if (!claimsBooked(reply)) return false;
  return !(await hasAppointment(leadId));
}

module.exports = {
  BOOKED_CLAIM_RE,
  claimsBooked,
  buyerAgrees,
  hasAppointment,
  isFalseBookingClaim,
};
