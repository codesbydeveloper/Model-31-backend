const pool = require("../config/database");
const {
  DEALER_CODE,
  normalizeRepCode,
  findSalespersonByRepCode,
} = require("./billboardRepCodeService");

// Job 3 Step 4: inbound SMS scanner for DEALER / REP_XX routing.
// Order (after TCPA STOP is handled by the worker):
 // 1) already locked phone → same salesperson
 // 2) active REP_XX → assign + lock
 // 3) else → dealership pool (DEALER / no code / wrong code / inactive rep)

function extractRepCodeFromText(text) {
  const raw = String(text || "");
  if (!raw.trim()) return "";

  // Step 3: friendly text — "[Ref: REP_01]" or "Ref: REP_01"
  const refMarked =
    raw.match(/\[\s*ref\s*:\s*([A-Za-z0-9_-]+)\s*\]/i) ||
    raw.match(/\bref\s*:\s*([A-Za-z0-9_-]+)\b/i);
  if (refMarked) {
    const normalized = normalizeRepCode(refMarked[1]);
    if (normalized) return normalized;
  }

  // Legacy: "Code: REP_01" / "Code: DEALER"
  const codeMarked = raw.match(/\bcode\s*:?\s*([A-Za-z0-9_-]+)\b/i);
  if (codeMarked) {
    const normalized = normalizeRepCode(codeMarked[1]);
    if (normalized) return normalized;
  }

  return normalizeRepCode(raw);
}

function isStopKeyword(text) {
  const word = String(text || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, "");
  return ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"].includes(word);
}

async function findLockedLead(dealershipId, phone) {
  if (!dealershipId || !phone) return null;
  const [rows] = await pool.query(
    `SELECT id, salesperson_id, source_code, locked
     FROM leads
     WHERE dealership_id = ?
       AND customer_phone = ?
       AND locked = 1
       AND salesperson_id IS NOT NULL
     ORDER BY updated_at DESC
     LIMIT 1`,
    [dealershipId, phone]
  );
  return rows[0] || null;
}

async function salespersonStillValid(dealershipId, salespersonId) {
  if (!salespersonId) return null;
  const [rows] = await pool.query(
    `SELECT id, name, rep_code, is_active, role
     FROM users
     WHERE id = ?
       AND dealership_id = ?
       AND role = 'Salesperson'
     LIMIT 1`,
    [salespersonId, dealershipId]
  );
  return rows[0] || null;
}

async function writeRouting(leadId, { salespersonId, sourceCode, locked }) {
  await pool.query(
    `UPDATE leads
     SET salesperson_id = ?,
         source_code = ?,
         locked = ?,
         assigned_at = CASE
           WHEN ? IS NULL THEN assigned_at
           ELSE COALESCE(assigned_at, NOW())
         END,
         dispatch_status = CASE
           WHEN ? IS NULL THEN COALESCE(dispatch_status, 'WAITING')
           ELSE 'ASSIGNED'
         END,
         source = CASE
           WHEN source IS NULL OR source = '' THEN 'Social Billboard'
           ELSE source
         END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [
      salespersonId || null,
      sourceCode || DEALER_CODE,
      locked ? 1 : 0,
      salespersonId || null,
      salespersonId || null,
      leadId,
    ]
  );
}

/**
 * Apply multi-rep routing to a lead for one inbound SMS.
 * Returns { route, sourceCode, salespersonId, locked, repName }.
 */
async function applyBillboardRepScan({
  dealershipId,
  leadId,
  phone,
  text,
  skipStop = true,
} = {}) {
  if (!dealershipId || !leadId) {
    return { route: "skipped", sourceCode: null, salespersonId: null, locked: false };
  }
  if (skipStop && isStopKeyword(text)) {
    return { route: "stop_skipped", sourceCode: null, salespersonId: null, locked: false };
  }

  // 1) Already locked → keep the same salesperson (Rule E).
  const lockedLead = await findLockedLead(dealershipId, phone);
  if (lockedLead?.salesperson_id) {
    const still = await salespersonStillValid(dealershipId, lockedLead.salesperson_id);
    if (still) {
      const sourceCode = lockedLead.source_code || still.rep_code || DEALER_CODE;
      await writeRouting(leadId, {
        salespersonId: still.id,
        sourceCode,
        locked: true,
      });
      return {
        route: "locked",
        sourceCode,
        salespersonId: still.id,
        locked: true,
        repName: still.name || "",
        repCode: still.rep_code || sourceCode,
      };
    }
  }

  const code = extractRepCodeFromText(text);

  // 2) Active REP_XX → assign + lock (Rules D, I).
  if (code && code !== DEALER_CODE) {
    const rep = await findSalespersonByRepCode(dealershipId, code);
    if (rep && rep.isActive) {
      await writeRouting(leadId, {
        salespersonId: rep.id,
        sourceCode: rep.repCode,
        locked: true,
      });
      return {
        route: "assigned",
        sourceCode: rep.repCode,
        salespersonId: rep.id,
        locked: true,
        repName: rep.name || "",
        repCode: rep.repCode,
      };
    }
    // Wrong code or inactive rep → pool (Rules F, G).
  }

  // 3) DEALER / no code / wrong / inactive → dealership pool.
  await writeRouting(leadId, {
    salespersonId: null,
    sourceCode: DEALER_CODE,
    locked: false,
  });
  return {
    route: "pool",
    sourceCode: DEALER_CODE,
    salespersonId: null,
    locked: false,
    attemptedCode: code || null,
  };
}

module.exports = {
  extractRepCodeFromText,
  isStopKeyword,
  applyBillboardRepScan,
};
