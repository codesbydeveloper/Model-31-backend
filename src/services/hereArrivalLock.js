/**
 * STEP 2: "No-renegotiation" HERE lock wording.
 * Used by Brain (visit confirm / closing) and 24h / 2h appointment reminders.
 *
 * STEP 3: inbound arrival phrases → verified_showroom_visits.
 */
const HERE_ARRIVAL_LOCK_TEXT =
  "When you pull into the lot, reply HERE so your exact text quote and VIP notes pop up on the manager's screen—that way you don't have to start over or renegotiate from scratch when you walk in.";

const HERE_ARRIVAL_BRAIN_RULE =
  `After confirming a showroom visit / appointment or during closing handoff, include this exact instruction (verbatim): "${HERE_ARRIVAL_LOCK_TEXT}"`;

/** Exact arrival phrases (client STEP 3), including "at the lot". */
const HERE_ARRIVAL_PHRASE_RE =
  /^\s*(here|i['’]?m\s+here|im\s+here|i\s+am\s+here|on\s+the\s+lot|at\s+the\s+lot|arrived)\s*[!.]*\s*$/i;

function isHereArrivalText(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  if (HERE_ARRIVAL_PHRASE_RE.test(raw)) return true;
  const compact = raw.toUpperCase().replace(/[^A-Z]/g, "");
  return ["HERE", "IMHERE", "IAMHERE", "HERENOW", "ARRIVED", "ONTHELOT", "ATTHELOT"].includes(
    compact
  );
}

function appendHereArrivalLock(body) {
  const text = String(body || "").trim();
  if (!text) return HERE_ARRIVAL_LOCK_TEXT;
  if (text.includes("reply HERE so your exact text quote")) return text;
  return `${text} ${HERE_ARRIVAL_LOCK_TEXT}`;
}

module.exports = {
  HERE_ARRIVAL_LOCK_TEXT,
  HERE_ARRIVAL_BRAIN_RULE,
  HERE_ARRIVAL_PHRASE_RE,
  isHereArrivalText,
  appendHereArrivalLock,
};
