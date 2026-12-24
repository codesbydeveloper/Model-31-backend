/**
 * Code-level booking guard (Voice + SMS).
 * The AI may never tell a buyer they are booked unless an appointment row exists.
 */
const Appointment = require("../models/Appointment");

const BOOKED_CLAIM_RE =
  /\b(you'?re (all )?(set|booked|scheduled|confirmed|locked in|locked|reserved)|you are (all )?(set|booked|scheduled|confirmed|locked in|locked|reserved)|(we|i)('ve| have) (got )?you (down|in|scheduled|booked|set|confirmed|locked in|locked|reserved)|(i'?ve|i have|we'?ve|we have|i|we) (just |already |now )?((booked|scheduled|reserved|secured|penciled|pencilled|locked) (in |down |you in |it in )?(you|your|it|that|this|everything)(?!['’])|(confirmed|held|saved) (you|your))|(it'?s|it is|that'?s|that is|everything'?s|everything is) (all )?(locked in|locked|reserved|secured|on the books|penciled in|pencilled in)|your (appointment|visit|test drive|spot|slot|time|reservation) (is|has been) (all )?(booked|scheduled|confirmed|set|locked in|locked|reserved|secured|saved|held)|see you (then|tomorrow|today|on \w+))\b/i;

const AGREE_RE =
  /\b(yes|yeah|yep|yup|ya|uh[\s-]?huh|mm[\s-]?hmm|mhm|you bet(cha)?|for sure|sure( thing| is| does)?|absolutely|definitely|totally|100 percent|that'?s (right|it|the one|fine)|correct|right|spot on|bingo|you got it|sounds (good|great|perfect)|works for me|that works|go ahead|go for it|lock it in|put me down|all good|good to go|ok|okay|perfect|great|let'?s do it|book it|deal)\b/i;
const DECLINE_RE =
  /\b(no|nope|nah|uh[\s-]?uh|not now|not today|not really|not quite|not right|not correct|wrong|incorrect|different( number)?|actually|hold on|wait|can'?t|cannot|busy)\b/i;

/** Unicode-safe: "cómo no" is YES and must be checked before English "no". */
const ES_AGREE_RE =
  /(?:^|[^\p{L}])(s[ií]|dale|claro|exacto|perfecto|vale|listo|cabal|de\s+una|c[oó]mo\s+no|por\s+supuesto|as[ií]\s+es|correcto|s[ií]\s+se[nñ]or)(?=$|[^\p{L}])/iu;
const ES_DECLINE_RE =
  /(?:^|[^\p{L}])(para\s+nada|otro\s+n[uú]mero|n[uú]mero\s+(equivocado|incorrecto|diferente|distinto)|no\s+es(\s+ese)?|incorrecto|equivocado|no\s+gracias|ahora\s+no|mejor\s+no|ninguno)(?=$|[^\p{L}])/iu;
const SHORT_YES_RE = /^(s[ií]|dale|claro|exacto|bueno|perfecto|vale|ok|okay|listo)[.!?]*$/iu;
const SHORT_NO_RE = /^(no|nope|nah|para\s+nada)[.!?]*$/iu;

/** Spanish "booked" claims (no trailing \b: accented endings are non-word chars). */
const ES_BOOKED_CLAIM_RE =
  /(?:^|[^\p{L}])((su|tu) (cita|visita|prueba de manejo) (ya )?(est[aá]|qued[oó]|fue) (confirmad[ao]|agendad[ao]|reservad[ao]|programad[ao]|apartad[ao]|list[ao])|(le|te) (he |hemos )?(agend[eé]|agendamos|reserv[eé]|reservamos|confirm[eé]|confirmamos|apart[eé]|apartamos)|ya (est[aá]|qued[oó]) (agendad[ao]|reservad[ao]|confirmad[ao])|(l[oae]s?|te) (espero|esperamos|estaremos esperando)|nos vemos (ma[nñ]ana|hoy|el|este|entonces|pronto)|(lo|la|le) tengo (anotad[ao]|apuntad[ao]|agendad[ao])|qued[oó] (agendad[ao]|reservad[ao]|confirmad[ao]|apartad[ao])|(est[aá]|queda) (agendad[ao]|reservad[ao]|confirmad[ao]|apartad[ao]) para (ti|usted)|(tu|su) cita (para|del?|el) [^.?!]{0,40}(est[aá]|queda|qued[oó]) (confirmad|agendad|reservad|apartad)[ao]|(podemos|puedo) confirmar (tu|su) cita(?![^.]*\?))/iu;

function claimsBooked(text) {
  const src = String(text || "").replace(/[’‘ʼ]/g, "'");
  return BOOKED_CLAIM_RE.test(src) || ES_BOOKED_CLAIM_RE.test(src);
}

const NO_PROBLEM_RE = /\b(no problems?|not a problems?|no worries)\b/i;

/**
 * Classify a caller confirmation reply.
 * Spanish YES (dale, cómo no) is checked first so "no" inside "cómo no" is not a decline.
 * Then NO / correction, then English YES.
 * Returns "no" | "yes" | "unknown".
 */
function classifyConfirmation(text) {
  const src = String(text || "").trim();
  if (!src) return "unknown";
  if (SHORT_YES_RE.test(src) || ES_AGREE_RE.test(src) || NO_PROBLEM_RE.test(src)) return "yes";
  if (SHORT_NO_RE.test(src) || ES_DECLINE_RE.test(src)) return "no";
  const stripped = src.replace(new RegExp(NO_PROBLEM_RE.source, "gi"), " ");
  if (DECLINE_RE.test(stripped)) return "no";
  if (AGREE_RE.test(src)) return "yes";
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
  ES_BOOKED_CLAIM_RE,
  AGREE_RE,
  DECLINE_RE,
  ES_AGREE_RE,
  ES_DECLINE_RE,
  NO_PROBLEM_RE,
  claimsBooked,
  classifyConfirmation,
  buyerAgrees,
  hasAppointment,
  isFalseBookingClaim,
};
