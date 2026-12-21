/**
 * Code-level booking guard (Voice + SMS).
 * The AI may never tell a buyer they are booked unless an appointment row exists.
 */
const Appointment = require("../models/Appointment");

const BOOKED_CLAIM_RE =
  /\b(you'?re (all )?(set|booked|scheduled|confirmed)|you are (all )?(set|booked|scheduled|confirmed)|we('ve| have) (got )?you (down|scheduled|booked|set|confirmed)|(i'?ve|i have|we'?ve|we have) (booked|scheduled|confirmed) (you|your)|your (appointment|visit|test drive) is (booked|scheduled|confirmed|set)|see you (then|tomorrow|today|on \w+))\b/i;

const AGREE_RE =
  /\b(yes|yeah|yep|yup|ya|uh[\s-]?huh|mm[\s-]?hmm|mhm|you bet(cha)?|for sure|sure( thing| is| does)?|absolutely|definitely|totally|100 percent|that'?s (right|it|the one|fine)|correct|right|spot on|bingo|you got it|sounds (good|great|perfect)|works for me|that works|go ahead|go for it|lock it in|put me down|all good|good to go|ok|okay|perfect|great|let'?s do it|book it|deal)\b/i;
const DECLINE_RE =
  /\b(no|nope|nah|uh[\s-]?uh|not now|not today|not really|not quite|not right|not correct|wrong|incorrect|different( number)?|actually|hold on|wait|can'?t|cannot|busy)\b/i;

function claimsBooked(text) {
  return BOOKED_CLAIM_RE.test(String(text || ""));
}

const NO_PROBLEM_RE = /\b(no problems?|not a problems?|no worries)\b/i;

/**
 * Classify a caller confirmation reply.
 * Always checks NO / correction BEFORE YES so mixed replies like
 * "Yeah, actually it's a different number" are treated as a correction.
 * "No problem" style phrases count as YES (whitelisted before the NO check).
 * Returns "no" | "yes" | "unknown".
 */
function classifyConfirmation(text) {
  const src = String(text || "");
  const stripped = src.replace(new RegExp(NO_PROBLEM_RE.source, "gi"), " ");
  if (DECLINE_RE.test(stripped)) return "no";
  if (NO_PROBLEM_RE.test(src) || AGREE_RE.test(src)) return "yes";
  return "unknown";
}

function buyerAgrees(text) {
  return classifyConfirmation(text) === "yes";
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
  AGREE_RE,
  DECLINE_RE,
  NO_PROBLEM_RE,
  claimsBooked,
  classifyConfirmation,
  buyerAgrees,
  hasAppointment,
  isFalseBookingClaim,
};
