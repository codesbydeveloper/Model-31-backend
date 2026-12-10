/**
 * Vanished VIN billing engine (Node).
 * Final $31 attribution: STEP 1 real VIN check → later non-retail / tiers / feed guard.
 * STEP 0 rules live in attributionBillingRules.js — this module enforces them.
 */
const { randomUUID, createHash } = require("crypto");
const pool = require("../config/database");
const { normalizePhone } = require("../utils/smsPhone");
const {
  FEE_USD,
  SOURCES,
  normalizeVin,
  recordSoldAttribution,
} = require("./soldAttributionService");
const { QUEUE_STATUS } = require("./vanishedInventoryService");
const {
  ATTRIBUTION_WINDOW_DAYS,
  TITLE_FALLBACK_DAYS,
  PENDING_AUTO_APPROVE_DAYS,
  MATCH_TYPES,
  ATTRIBUTION_TIERS,
  TIER_LABELS,
  OUTCOMES,
  SOURCE_BADGES,
  resolveAttributionOutcome,
  sourceBadgeFor,
  STACK_RULES,
} = require("./attributionBillingRules");

const GENESIS_HASH = "GENESIS_00000000000000000000000000000000";

const AUTO_SOURCE = SOURCES.AUTO_VIN_DROP || "AUTO_VIN_DROP";
const SWAP_SOURCE = SOURCES.SWAP_ATTRIBUTED || "SWAP_ATTRIBUTED";

/** Client doc: 17-char retail VIN — 12 [A-HJ-NPR-Z0-9] + last 5 digits (no I/O/Q). */
const VALID_RETAIL_VIN_RE = /^[A-HJ-NPR-Z0-9]{12}[0-9]{5}$/;

/** STEP 2: non-retail units must never generate a $31 charge. */
const NON_RETAIL_KEYWORDS_RE =
  /\b(WHOLESALE|AUCTION|LOANER|COURTESY|DEMO|DEALER\s*TRADE|IN\s*TRANSIT|SALVAGE)\b/i;

/**
 * STEP 1: temp / invalid VIN → never bill $31.
 */
function isValidRetailVin(vin) {
  const raw = String(vin || "")
    .trim()
    .toUpperCase();
  return Boolean(raw && VALID_RETAIL_VIN_RE.test(raw));
}

/**
 * STEP 2: WHOLESALE / AUCTION / LOANER / … in description / trim / stock / notes.
 */
function isNonRetailUnit(car = {}) {
  const combined = [
    car.description,
    car.trim,
    car.trim_text,
    car.trimText,
    car.stock_number,
    car.stockNumber,
    car.last_check_note,
    car.lastCheckNote,
    car.status_note,
    car.statusNote,
    car.notes,
    car.vehicle_title,
    car.vehicleTitle,
  ]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(" ");
  if (!combined) return false;
  return NON_RETAIL_KEYWORDS_RE.test(combined);
}

function ledgerId() {
  return `mbl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function sha256Json(payload) {
  return createHash("sha256")
    .update(JSON.stringify(payload, Object.keys(payload).sort()), "utf8")
    .digest("hex");
}

const CHAIN_LOCK_NAME = "model31_billing_ledger_chain";

/**
 * STEP 5: read tip of hash chain.
 * Pass a transaction connection to use FOR UPDATE (locked).
 */
async function getLastChainHash(conn = null) {
  const db = conn || pool;
  const sql = conn
    ? `SELECT id, sha256_fingerprint FROM model31_billing_ledger
       ORDER BY billed_at DESC, created_at DESC, id DESC
       LIMIT 1
       FOR UPDATE`
    : `SELECT id, sha256_fingerprint FROM model31_billing_ledger
       ORDER BY billed_at DESC, created_at DESC, id DESC
       LIMIT 1`;
  const [rows] = await db.query(sql);
  return rows[0]?.sha256_fingerprint || GENESIS_HASH;
}

/**
 * Serialize chain appends: GET_LOCK + transaction + FOR UPDATE tip read.
 */
async function withLockedChainAppend(workFn) {
  const conn = await pool.getConnection();
  let lockHeld = false;
  try {
    const [lockRows] = await conn.query(
      `SELECT GET_LOCK(?, 15) AS got`,
      [CHAIN_LOCK_NAME]
    );
    if (Number(lockRows[0]?.got) !== 1) {
      throw new Error("BILLING_CHAIN_LOCK_TIMEOUT");
    }
    lockHeld = true;

    await conn.beginTransaction();
    const result = await workFn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    if (lockHeld) {
      try {
        await conn.query(`SELECT RELEASE_LOCK(?)`, [CHAIN_LOCK_NAME]);
      } catch {
        /* ignore */
      }
    }
    conn.release();
  }
}

/**
 * Rule 1: already billed via Mark Sold / Sold CSV / SMS / prior auto charge?
 */
async function isAlreadyBilled(dealershipId, vin, leadId = null) {
  const vinKey = normalizeVin(vin);
  if (!dealershipId || !vinKey) {
    return { billed: false };
  }

  const [attr] = await pool.query(
    `SELECT id, attribution_source, sha256_fingerprint
     FROM sold_attribution_log
     WHERE dealership_id = ? AND vin = ?
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  if (attr[0]) {
    return {
      billed: true,
      reason: "ALREADY_BILLED_ATTRIBUTION",
      source: attr[0].attribution_source,
      fingerprint: attr[0].sha256_fingerprint || null,
      attributionId: attr[0].id,
    };
  }

  const [ledger] = await pool.query(
    `SELECT id, attribution_source, sha256_fingerprint, payment_status
     FROM model31_billing_ledger
     WHERE dealership_id = ?
       AND vin = ?
       AND entry_type = 'CHARGE'
       AND payment_status <> 'disputed_void'
     ORDER BY billed_at DESC
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  if (ledger[0]) {
    return {
      billed: true,
      reason: "ALREADY_BILLED_LEDGER",
      source: ledger[0].attribution_source,
      fingerprint: ledger[0].sha256_fingerprint || null,
      ledgerId: ledger[0].id,
    };
  }

  if (leadId) {
    const [byLead] = await pool.query(
      `SELECT id FROM model31_billing_ledger
       WHERE dealership_id = ?
         AND lead_id = ?
         AND entry_type = 'CHARGE'
         AND payment_status <> 'disputed_void'
       LIMIT 1`,
      [dealershipId, leadId]
    );
    if (byLead[0]) {
      return { billed: true, reason: "ALREADY_BILLED_LEAD", ledgerId: byLead[0].id };
    }
  }

  return { billed: false };
}

/**
 * Rule 3: VIN title sold check.
 */
async function checkVinTitleSold(vin, vanishedAt) {
  const when =
    vanishedAt instanceof Date ? vanishedAt : new Date(vanishedAt || Date.now());
  const apiKey = String(process.env.VIN_TITLE_API_KEY || "").trim();

  if (!apiKey) {
    const ageMs = Date.now() - when.getTime();
    const days = ageMs / (24 * 60 * 60 * 1000);
    return {
      sold: days >= TITLE_FALLBACK_DAYS,
      method: "FALLBACK_7_DAY_OFF_MARKET",
      daysOffMarket: Number(days.toFixed(2)),
    };
  }

  try {
    const url = `https://api.vinaudit.com/v2/query?vin=${encodeURIComponent(
      vin
    )}&key=${encodeURIComponent(apiKey)}&format=json`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) {
      return { sold: false, method: "VIN_TITLE_API_HTTP_ERROR", status: res.status };
    }
    const data = await res.json();
    const vanishedDay = when.toISOString().slice(0, 10);
    const titles = Array.isArray(data?.titles) ? data.titles : [];
    for (const t of titles) {
      const titleDate = String(t?.date || t?.title_date || "").slice(0, 10);
      if (titleDate && titleDate >= vanishedDay) {
        return { sold: true, method: "VIN_TITLE_API", titleDate };
      }
    }
    return { sold: false, method: "VIN_TITLE_API_NO_MATCH" };
  } catch (err) {
    return { sold: false, method: "VIN_TITLE_API_ERROR", error: err.message };
  }
}

/** Phones matched by last 10 digits (client doc). */
function phoneLast10(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 10) return "";
  return digits.slice(-10);
}

function hoursBetween(a, b) {
  const ta = new Date(a).getTime();
  const tb = new Date(b).getTime();
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 999999;
  return Math.abs(ta - tb) / 3600000;
}

function pickClosestVisit(visits, vanishedAt) {
  if (!visits?.length) return null;
  return [...visits].sort((a, b) => {
    const conf =
      Number(b.buyer_confirmed_purchase) - Number(a.buyer_confirmed_purchase);
    if (conf) return conf;
    return (
      hoursBetween(a.visited_at, vanishedAt) -
      hoursBetween(b.visited_at, vanishedAt)
    );
  })[0];
}

function messageHasExactVin(hay, vin) {
  const raw = String(vin || "").toUpperCase();
  if (!raw || raw.length < 6) return false;
  const tail = raw.slice(-6);
  // Word-ish boundary around full VIN or last-6 (same idea as client REGEXP)
  const fullRe = new RegExp(`(^|[^A-Z0-9])${raw}([^A-Z0-9]|$)`);
  const tailRe = new RegExp(`(^|[^A-Z0-9])${tail}([^A-Z0-9]|$)`);
  return fullRe.test(hay) || tailRe.test(hay);
}

function packTierMatch({
  attributionTier,
  lead,
  visit = null,
  exactVinMatch = false,
  modelMatch = false,
}) {
  const confirmed = Number(visit?.buyer_confirmed_purchase) === 1;
  let matchType = MATCH_TYPES.NONE;
  if (attributionTier === ATTRIBUTION_TIERS.TIER_1_EXACT_VIN) {
    matchType = MATCH_TYPES.VIN;
  } else if (attributionTier === ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP) {
    matchType = confirmed
      ? MATCH_TYPES.VISIT_CONFIRMED
      : MATCH_TYPES.VISIT_UNCONFIRMED;
  } else if (attributionTier === ATTRIBUTION_TIERS.TIER_3_SHOWROOM_VISIT_MATCH) {
    matchType = confirmed
      ? MATCH_TYPES.VISIT_CONFIRMED
      : MATCH_TYPES.VISIT_UNCONFIRMED;
  }

  return {
    matchType,
    attributionTier,
    tierLabel: TIER_LABELS[attributionTier] || attributionTier,
    lead,
    visit: visit || null,
    verifiedVisitType: visit?.visit_type || null,
    buyerConfirmedPurchase: confirmed,
    exactVinMatch: Boolean(exactVinMatch),
    modelMatch: Boolean(modelMatch),
    hoursFromVisit: visit
      ? hoursBetween(visit.visited_at, lead?.vanishedAtRef || Date.now())
      : null,
  };
}

function rankScore(candidate) {
  // Best buyer first: exact VIN → visit → same model → closest visit
  const exact = candidate.exactVinMatch ? 1 : 0;
  const visit = candidate.visit ? 1 : 0;
  const model = candidate.modelMatch ? 1 : 0;
  const hours =
    candidate.visit && candidate.hoursFromVisit != null
      ? candidate.hoursFromVisit
      : 999999;
  const lastTouch = candidate.lead?.last_ai_touch
    ? new Date(candidate.lead.last_ai_touch).getTime()
    : 0;
  return { exact, visit, model, hours, lastTouch };
}

function isBetterCandidate(a, b) {
  if (!b) return true;
  const sa = rankScore(a);
  const sb = rankScore(b);
  if (sa.exact !== sb.exact) return sa.exact > sb.exact;
  if (sa.visit !== sb.visit) return sa.visit > sb.visit;
  if (sa.model !== sb.model) return sa.model > sb.model;
  if (sa.hours !== sb.hours) return sa.hours < sb.hours;
  return sa.lastTouch > sb.lastTouch;
}

async function leadAlreadyCharged(dealershipId, leadId) {
  if (!leadId) return false;
  const [rows] = await pool.query(
    `SELECT id FROM model31_billing_ledger
     WHERE dealership_id = ?
       AND lead_id = ?
       AND entry_type = 'CHARGE'
       AND payment_status <> 'disputed_void'
     LIMIT 1`,
    [dealershipId, leadId]
  );
  return Boolean(rows[0]);
}

async function findLeadByPhoneLast10(dealershipId, last10) {
  if (!last10) return null;
  // Match last-10 in Node (avoids MySQL REGEXP_REPLACE version gaps)
  const [rows] = await pool.query(
    `SELECT id AS lead_id,
            customer_phone AS phone,
            customer_name AS buyer_name,
            buyer_tier,
            vehicle AS vehicle_interest,
            status AS lead_status
     FROM leads
     WHERE dealership_id = ?
     ORDER BY updated_at DESC
     LIMIT 300`,
    [dealershipId]
  );
  const hit = (rows || []).find((r) => phoneLast10(r.phone) === last10);
  if (!hit) {
    return {
      lead_id: null,
      phone: "",
      buyer_name: "",
      buyer_tier: "REGULAR",
      vehicle_interest: "",
      lead_status: null,
      first_ai_touch: null,
      last_ai_touch: null,
      total_messages: 0,
    };
  }
  return {
    ...hit,
    first_ai_touch: null,
    last_ai_touch: null,
    total_messages: 0,
  };
}

/**
 * STEP 3: Tier 1 / 2 / 3 matching in the 30 days before vanished_at.
 * Rank: exact VIN → visit → same model → closest visit.
 * Phones matched by last 10 digits. Model chat without a visit → no charge.
 */
async function findQualifiedAiLead(dealershipId, car, vanishedAt) {
  const when =
    vanishedAt instanceof Date ? vanishedAt : new Date(vanishedAt || Date.now());
  const windowStart = new Date(
    when.getTime() - ATTRIBUTION_WINDOW_DAYS * 24 * 60 * 60 * 1000
  );
  const vin = normalizeVin(car.vin);
  const model = String(car.model || "").trim();
  const modelUpper = model.toUpperCase();

  const [visitRows] = await pool.query(
    `SELECT id, customer_phone, visit_type, vehicle_discussed,
            buyer_confirmed_purchase, checkin_sent, visited_at
     FROM verified_showroom_visits
     WHERE dealership_id = ?
       AND visited_at BETWEEN ? AND ?
     ORDER BY buyer_confirmed_purchase DESC, visited_at DESC`,
    [dealershipId, windowStart, when]
  );

  const visitsByLast10 = new Map();
  for (const v of visitRows || []) {
    const key = phoneLast10(v.customer_phone);
    if (!key) continue;
    if (!visitsByLast10.has(key)) visitsByLast10.set(key, []);
    visitsByLast10.get(key).push(v);
  }

  const [rows] = await pool.query(
    `SELECT l.id AS lead_id,
            l.customer_phone AS phone,
            l.customer_name AS buyer_name,
            l.buyer_tier,
            l.vehicle AS vehicle_interest,
            l.status AS lead_status,
            MIN(m.created_at) AS first_ai_touch,
            MAX(m.created_at) AS last_ai_touch,
            COUNT(m.id) AS total_messages
     FROM leads l
     INNER JOIN conversation_messages m ON m.lead_id = l.id
     WHERE l.dealership_id = ?
       AND m.created_at BETWEEN ? AND ?
     GROUP BY l.id
     HAVING total_messages >= 2
     ORDER BY last_ai_touch DESC
     LIMIT 100`,
    [dealershipId, windowStart, when]
  );

  let best = null;
  const seenLeadIds = new Set();

  for (const row of rows || []) {
    if (await leadAlreadyCharged(dealershipId, row.lead_id)) continue;
    seenLeadIds.add(row.lead_id);

    const last10 = phoneLast10(row.phone);
    const visit = pickClosestVisit(visitsByLast10.get(last10) || [], when);

    const [msgs] = await pool.query(
      `SELECT message FROM conversation_messages
       WHERE lead_id = ?
       ORDER BY created_at DESC
       LIMIT 40`,
      [row.lead_id]
    );
    const msgText = (msgs || [])
      .map((m) => String(m.message || "").toUpperCase())
      .join(" ");
    const interest = String(row.vehicle_interest || "").toUpperCase();
    const hay = `${interest}\n${msgText}`;

    const exactVinMatch = messageHasExactVin(hay, vin);
    const modelMatch =
      Boolean(modelUpper) &&
      modelUpper.length >= 2 &&
      hay.includes(modelUpper);

    // Qualify only with exact VIN chat OR a showroom visit (model-only = no charge)
    if (!exactVinMatch && !visit) continue;

    let attributionTier = null;
    if (exactVinMatch) {
      attributionTier = ATTRIBUTION_TIERS.TIER_1_EXACT_VIN;
    } else if (visit && !modelMatch) {
      attributionTier = ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP;
    } else if (visit) {
      attributionTier = ATTRIBUTION_TIERS.TIER_3_SHOWROOM_VISIT_MATCH;
    } else {
      continue;
    }

    const candidate = packTierMatch({
      attributionTier,
      lead: { ...row, vanishedAtRef: when },
      visit,
      exactVinMatch,
      modelMatch,
    });
    candidate.hoursFromVisit = visit
      ? hoursBetween(visit.visited_at, when)
      : 999999;

    if (isBetterCandidate(candidate, best)) best = candidate;
  }

  // Visit-only buyers (HERE without 2+ AI messages) still qualify for Tier 2/3
  for (const [last10, list] of visitsByLast10.entries()) {
    const visit = pickClosestVisit(list, when);
    if (!visit) continue;
    const lead = await findLeadByPhoneLast10(dealershipId, last10);
    if (lead?.lead_id) {
      if (seenLeadIds.has(lead.lead_id)) continue;
      if (await leadAlreadyCharged(dealershipId, lead.lead_id)) continue;
    }

    const interest = String(lead?.vehicle_interest || "").toUpperCase();
    const discussed = String(visit.vehicle_discussed || "").toUpperCase();
    const hay = `${interest}\n${discussed}`;
    const modelMatch =
      Boolean(modelUpper) &&
      modelUpper.length >= 2 &&
      hay.includes(modelUpper);

    const attributionTier = modelMatch
      ? ATTRIBUTION_TIERS.TIER_3_SHOWROOM_VISIT_MATCH
      : ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP;

    const candidate = packTierMatch({
      attributionTier,
      lead: { ...(lead || {}), vanishedAtRef: when },
      visit,
      exactVinMatch: false,
      modelMatch,
    });
    candidate.hoursFromVisit = hoursBetween(visit.visited_at, when);

    if (isBetterCandidate(candidate, best)) best = candidate;
  }

  return best;
}

async function loadTranscript(leadId) {
  const [rows] = await pool.query(
    `SELECT sender_type, message, created_at
     FROM conversation_messages
     WHERE lead_id = ?
     ORDER BY created_at ASC`,
    [leadId]
  );
  return (rows || []).map((r) => ({
    role: r.sender_type,
    body: r.message,
    at:
      r.created_at instanceof Date
        ? r.created_at.toISOString()
        : String(r.created_at || ""),
  }));
}

async function appendLedgerCharge({
  dealershipId,
  leadId,
  vin,
  feeUsd = FEE_USD,
  attributionSource,
  matchType,
  proofPayload,
  paymentStatus = "invoiced",
}) {
  // STEP 5: locked tip read so concurrent bills cannot fork the chain
  return withLockedChainAppend(async (conn) => {
    const previousHash = await getLastChainHash(conn);
    const billedAt = new Date().toISOString();
    const payload = {
      ...proofPayload,
      previous_hash: previousHash,
      billed_at: billedAt,
    };
    const fingerprint = sha256Json(payload);
    payload.sha256_fingerprint = fingerprint;

    const attributionTier =
      proofPayload?.attribution_tier ||
      proofPayload?.attributionTier ||
      null;

    const id = ledgerId();
    await conn.query(
      `INSERT INTO model31_billing_ledger
        (id, dealership_id, lead_id, vin, fee_usd, attribution_source, match_type,
         attribution_tier, proof_json, previous_hash, sha256_fingerprint, payment_status,
         entry_type, billed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CHARGE', NOW())`,
      [
        id,
        dealershipId,
        leadId || null,
        normalizeVin(vin),
        feeUsd,
        attributionSource,
        matchType,
        attributionTier,
        JSON.stringify(payload),
        previousHash,
        fingerprint,
        paymentStatus,
      ]
    );

    return {
      id,
      fingerprint,
      previousHash,
      proof: payload,
      attributionTier,
    };
  });
}

/**
 * Append-only void (Rule 5). Never UPDATE/DELETE the original charge row.
 */
async function voidLedgerCharge({
  dealershipId,
  vin,
  reason = "manual_void",
  actor = null,
} = {}) {
  const vinKey = normalizeVin(vin);

  return withLockedChainAppend(async (conn) => {
    const [rows] = await conn.query(
      `SELECT * FROM model31_billing_ledger
       WHERE dealership_id = ?
         AND vin = ?
         AND entry_type = 'CHARGE'
         AND payment_status <> 'disputed_void'
       ORDER BY billed_at DESC
       LIMIT 1
       FOR UPDATE`,
      [dealershipId, vinKey]
    );
    const charge = rows[0];
    if (!charge) {
      return { voided: false, reason: "NO_CHARGE_FOUND" };
    }

    const previousHash = await getLastChainHash(conn);
    const proof = {
      voids_ledger_id: charge.id,
      original_fingerprint: charge.sha256_fingerprint,
      reason,
      actor,
      voided_at: new Date().toISOString(),
      previous_hash: previousHash,
    };
    const fingerprint = sha256Json(proof);
    proof.sha256_fingerprint = fingerprint;

    const id = ledgerId();
    await conn.query(
      `INSERT INTO model31_billing_ledger
        (id, dealership_id, lead_id, vin, fee_usd, attribution_source, match_type,
         proof_json, previous_hash, sha256_fingerprint, payment_status, entry_type,
         voids_ledger_id, billed_at)
       VALUES (?, ?, ?, ?, 0, ?, 'void', ?, ?, ?, 'disputed_void', 'VOID', ?, NOW())`,
      [
        id,
        dealershipId,
        charge.lead_id,
        vinKey,
        "VOID",
        JSON.stringify(proof),
        previousHash,
        fingerprint,
        charge.id,
      ]
    );

    return { voided: true, id, voidsLedgerId: charge.id, fingerprint };
  });
}

/**
 * STEP 4: feed-health guard — pause billing when CSV is stale or lot mass-dropped.
 * 1) No completed inventory CSV in 48h → pause
 * 2) >25% of lot vanished in 24h → pause
 */
async function isDealerFeedHealthy(dealershipId, { now = new Date() } = {}) {
  if (!dealershipId) {
    return { healthy: false, reason: "MISSING_DEALERSHIP" };
  }

  const [batchRows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM ingestion_batches
     WHERE dealership_id = ?
       AND source_type IN ('csv_inventory', 'csv_inventory_portal')
       AND status = 'COMPLETED'
       AND completed_at IS NOT NULL
       AND completed_at >= DATE_SUB(?, INTERVAL 48 HOUR)`,
    [dealershipId, now]
  );
  const csvCount = Number(batchRows[0]?.cnt || 0);
  if (csvCount === 0) {
    return {
      healthy: false,
      reason: "FEED_STALE_NO_CSV_48H",
      csvCompletedIn48h: 0,
    };
  }

  const [activeRows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM merchandising_vehicles
     WHERE dealership_id = ?
       AND UPPER(COALESCE(status, '')) NOT IN ('SOLD', 'REMOVED')
       AND vin IS NOT NULL
       AND TRIM(vin) <> ''`,
    [dealershipId]
  );
  const [droppedRows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM vanished_inventory_queue
     WHERE dealership_id = ?
       AND vanished_at >= DATE_SUB(?, INTERVAL 24 HOUR)`,
    [dealershipId, now]
  );

  const activeCnt = Number(activeRows[0]?.cnt || 0);
  const dropped24h = Number(droppedRows[0]?.cnt || 0);
  const denom = activeCnt + dropped24h;
  const dropRatio = denom > 0 ? dropped24h / denom : 0;

  if (activeCnt > 0 && dropRatio > 0.25) {
    return {
      healthy: false,
      reason: "FEED_MASS_DROP_PAUSE",
      activeCnt,
      dropped24h,
      dropRatio: Number(dropRatio.toFixed(4)),
      csvCompletedIn48h: csvCount,
    };
  }

  return {
    healthy: true,
    reason: null,
    activeCnt,
    dropped24h,
    dropRatio: Number(dropRatio.toFixed(4)),
    csvCompletedIn48h: csvCount,
  };
}

/** STEP 7 worker gate order (locked). */
const WORKER_PIPELINE = Object.freeze([
  "feed_health",
  "vin_check",
  "non_retail",
  "tier_match",
  "never_twice",
  "bill_or_pending",
]);

const TERMINAL_NO_CHARGE_REASONS = new Set([
  "INVALID_OR_TEMP_VIN",
  "NON_RETAIL_WHOLESALE_OR_LOANER",
]);

/**
 * STEP C / STEP 6–7: verify + bill one vanished car.
 * Order: feed health → VIN → non-retail → tier match → never twice → bill/pending.
 * dryRun:true → preview only; nothing is saved.
 */
async function verifyAndBillVanishedVin({
  dealershipId,
  car,
  titleTransferConfirmed = null,
  forceApprove = false,
  dryRun = false,
} = {}) {
  if (!dealershipId || !car?.vin) {
    return {
      billed: false,
      reason: "MISSING_INPUT",
      dryRun: Boolean(dryRun),
      pipeline: WORKER_PIPELINE,
      gate: "input",
    };
  }

  // 1) feed health (SA forceApprove / dryRun preview may continue)
  let feedHealth = null;
  let feedPaused = false;
  if (!forceApprove) {
    feedHealth = await isDealerFeedHealthy(dealershipId);
    if (!feedHealth.healthy) {
      feedPaused = true;
      if (!dryRun) {
        return {
          billed: false,
          dryRun: false,
          feedPaused: true,
          reason: feedHealth.reason || "FEED_UNHEALTHY",
          feedHealth,
          pipeline: WORKER_PIPELINE,
          gate: "feed_health",
        };
      }
    }
  }

  const vin = normalizeVin(car.vin);
  const vanishedAt = car.vanished_at || car.vanishedAt || new Date();

  // 2) VIN check — temp / invalid → no charge
  if (!isValidRetailVin(vin)) {
    return {
      billed: false,
      dryRun: Boolean(dryRun),
      reason: "INVALID_OR_TEMP_VIN",
      vin: vin || String(car.vin || "").trim().toUpperCase(),
      pipeline: WORKER_PIPELINE,
      gate: "vin_check",
    };
  }

  // 3) non-retail keywords → no charge
  if (isNonRetailUnit(car)) {
    return {
      billed: false,
      dryRun: Boolean(dryRun),
      reason: "NON_RETAIL_WHOLESALE_OR_LOANER",
      vin,
      pipeline: WORKER_PIPELINE,
      gate: "non_retail",
    };
  }

  // Title / retail-sold gate (needed before billing; not a STEP 7 rename)
  let title = titleTransferConfirmed;
  let titleMeta = null;
  if (title === null || title === undefined) {
    titleMeta = await checkVinTitleSold(vin, vanishedAt);
    title = Boolean(titleMeta.sold);
  }
  if (!title && !forceApprove) {
    return {
      billed: false,
      dryRun: Boolean(dryRun),
      reason: "NOT_RETAIL_SOLD_OR_STILL_PENDING",
      titleCheck: titleMeta,
      vin,
      pipeline: WORKER_PIPELINE,
      gate: "title_check",
    };
  }

  // 4) tier match
  const match = await findQualifiedAiLead(dealershipId, car, vanishedAt);
  if (!match) {
    return {
      billed: false,
      dryRun: Boolean(dryRun),
      reason: "NO_VISIT_OR_EXACT_VIN_MATCH",
      vin,
      pipeline: WORKER_PIPELINE,
      gate: "tier_match",
    };
  }

  const decision = resolveAttributionOutcome({
    matchType: match.matchType,
    buyerConfirmedPurchase: Boolean(match.buyerConfirmedPurchase),
    attributionTier: match.attributionTier,
  });
  const attributionSource =
    decision.attributionSource ||
    (match.attributionTier === ATTRIBUTION_TIERS.TIER_1_EXACT_VIN
      ? AUTO_SOURCE
      : SWAP_SOURCE);
  const attributionTier =
    decision.attributionTier || match.attributionTier || null;
  const tierLabel =
    decision.tierLabel || TIER_LABELS[attributionTier] || attributionTier;

  const visitProof = {
    verified_visit_type: match.verifiedVisitType || match.visit?.visit_type || null,
    buyer_confirmed_purchase: Boolean(match.buyerConfirmedPurchase),
    visit_id: match.visit?.id || null,
    vehicle_discussed: match.visit?.vehicle_discussed || null,
  };

  const leadId = match.lead?.lead_id || null;
  const vehicleTitle =
    car.vehicle_title ||
    car.vehicleTitle ||
    [car.year, car.make, car.model].filter(Boolean).join(" ").trim() ||
    vin;

  if (decision.outcome === OUTCOMES.NO_CHARGE && !forceApprove) {
    return {
      billed: false,
      dryRun: Boolean(dryRun),
      reason: decision.reason || "NO_VISIT_OR_EXACT_VIN_MATCH",
      matchType: match.matchType || MATCH_TYPES.NONE,
      attributionTier,
      tierLabel,
      vin,
      pipeline: WORKER_PIPELINE,
      gate: "tier_match",
    };
  }

  // 5) never twice — after tier match, before bill/pending write
  const dup = await isAlreadyBilled(dealershipId, vin, leadId);
  if (dup.billed) {
    if (!dryRun) {
      await pool.query(
        `UPDATE vanished_inventory_queue
         SET status = ?
         WHERE dealership_id = ? AND vin = ? AND status IN (?, ?)`,
        [
          QUEUE_STATUS.BILLED_SOLD,
          dealershipId,
          vin,
          QUEUE_STATUS.PENDING_SALE_CHECK,
          QUEUE_STATUS.PENDING_REVIEW,
        ]
      );
    }
    return {
      billed: false,
      dryRun: Boolean(dryRun),
      duplicate: true,
      reason: dup.reason,
      source: dup.source || null,
      fingerprint: dup.fingerprint || null,
      attributionId: dup.attributionId || null,
      ledgerId: dup.ledgerId || null,
      vin,
      leadId,
      attributionTier,
      tierLabel,
      tier: attributionTier,
      pipeline: WORKER_PIPELINE,
      gate: "never_twice",
    };
  }

  // 6) bill or pending review
  if (decision.outcome === OUTCOMES.PENDING_REVIEW && !forceApprove) {
    const pendingSince = new Date();
    if (!dryRun) {
      await pool.query(
        `UPDATE vanished_inventory_queue
         SET status = ?,
             pending_since = COALESCE(pending_since, NOW())
         WHERE dealership_id = ? AND vin = ?`,
        [QUEUE_STATUS.PENDING_REVIEW, dealershipId, vin]
      );
    }
    return {
      billed: false,
      dryRun: Boolean(dryRun),
      dryRunWouldPending: Boolean(dryRun),
      reason: decision.reason,
      feedPaused,
      feedHealth,
      matchType: match.matchType,
      attributionTier,
      tierLabel,
      tier: attributionTier,
      leadId,
      phone: match.lead?.phone || "",
      vin,
      vehicle: vehicleTitle,
      pendingReview: true,
      sourceBadge: decision.sourceBadge,
      attributionSource,
      autoApproveAfterDays: decision.autoApproveAfterDays,
      autoApprovesOn: autoApprovesOnDate(pendingSince),
      verifiedVisitType: visitProof.verified_visit_type,
      buyerConfirmedPurchase: visitProof.buyer_confirmed_purchase,
      stack: STACK_RULES,
      pipeline: WORKER_PIPELINE,
      gate: "bill_or_pending",
    };
  }

  if (dryRun) {
    return {
      billed: false,
      dryRun: true,
      dryRunWouldBill: true,
      reason: feedPaused
        ? feedHealth?.reason || "FEED_UNHEALTHY"
        : "DRY_RUN_WOULD_BILL",
      feedPaused,
      feedHealth,
      tier: attributionTier,
      attributionTier,
      tierLabel,
      dealershipId,
      leadId,
      phone: match.lead?.phone || "",
      vin,
      vehicle: vehicleTitle,
      matchType: match.matchType,
      attributionSource,
      sourceBadge: decision.sourceBadge,
      verifiedVisitType: visitProof.verified_visit_type,
      buyerConfirmedPurchase: visitProof.buyer_confirmed_purchase,
      feeUsd: FEE_USD,
      pipeline: WORKER_PIPELINE,
      gate: "bill_or_pending",
    };
  }

  const transcript = leadId ? await loadTranscript(leadId) : [];
  const transcriptSha = createHash("sha256")
    .update(JSON.stringify(transcript))
    .digest("hex");

  const proofBase = {
    dealer_id: dealershipId,
    lead_id: leadId,
    buyer_phone: match.lead?.phone || "",
    buyer_name: match.lead?.buyer_name || "",
    buyer_path: match.lead?.buyer_tier || "REGULAR",
    vin,
    stock_number: car.stock_number || car.stockNumber || "",
    vehicle: vehicleTitle,
    fee_usd: FEE_USD,
    attribution_method: attributionSource,
    match_type: match.matchType,
    attribution_tier: attributionTier,
    attribution_tier_label: tierLabel,
    verified_visit_type: visitProof.verified_visit_type,
    buyer_confirmed_purchase: visitProof.buyer_confirmed_purchase,
    visit_id: visitProof.visit_id,
    vehicle_discussed: visitProof.vehicle_discussed,
    vanished_from_inventory_at:
      vanishedAt instanceof Date
        ? vanishedAt.toISOString()
        : String(vanishedAt),
    first_ai_touch_at:
      match.lead?.first_ai_touch instanceof Date
        ? match.lead.first_ai_touch.toISOString()
        : match.lead?.first_ai_touch
          ? String(match.lead.first_ai_touch)
          : null,
    last_ai_touch_at:
      match.lead?.last_ai_touch instanceof Date
        ? match.lead.last_ai_touch.toISOString()
        : match.lead?.last_ai_touch
          ? String(match.lead.last_ai_touch)
          : null,
    transcript_sha256: transcriptSha,
    title_check: titleMeta,
  };

  const ledger = await appendLedgerCharge({
    dealershipId,
    leadId,
    vin,
    feeUsd: FEE_USD,
    attributionSource,
    matchType: match.matchType,
    proofPayload: proofBase,
    paymentStatus: "invoiced",
  });

  const attr = await recordSoldAttribution({
    dealershipId,
    vin,
    stockNumber: car.stock_number || car.stockNumber || "",
    vehicleTitle,
    buyerName: match.lead?.buyer_name || "",
    buyerPhone: match.lead?.phone || "",
    attributionSource,
    soldAt: vanishedAt,
    leadId,
  });

  await pool.query(
    `UPDATE vanished_inventory_queue
     SET status = ?
     WHERE dealership_id = ? AND vin = ?`,
    [QUEUE_STATUS.BILLED_SOLD, dealershipId, vin]
  );

  return {
    billed: true,
    dryRun: false,
    sha256Fingerprint: ledger.fingerprint,
    fingerprint: ledger.fingerprint,
    ledgerId: ledger.id,
    attributionId: attr.id || null,
    matchType: match.matchType,
    leadId,
    attributionSource,
    attributionTier,
    tierLabel,
    tier: attributionTier,
    vin,
    sourceBadge: decision.sourceBadge,
    verifiedVisitType: visitProof.verified_visit_type,
    buyerConfirmedPurchase: visitProof.buyer_confirmed_purchase,
    proof: ledger.proof,
    duplicate: Boolean(attr.duplicate),
    pipeline: WORKER_PIPELINE,
    gate: "bill_or_pending",
  };
}

/**
 * STEP 7 worker: feed health → VIN → non-retail → tier → never twice → bill/pending.
 * Also: 72h+ pending_sale_check → evaluate; 14d unmatched → removed_unbilled.
 */
async function runVanishedVinBillingWorker({
  now = new Date(),
  minAgeHours = 72,
  unbilledDays = 14,
  dryRun = false,
  dealershipId = null,
} = {}) {
  const params = [QUEUE_STATUS.PENDING_SALE_CHECK, now, minAgeHours];
  let sql = `SELECT *
     FROM vanished_inventory_queue
     WHERE status = ?
       AND vanished_at <= DATE_SUB(?, INTERVAL ? HOUR)`;
  if (dealershipId) {
    sql += ` AND dealership_id = ?`;
    params.push(dealershipId);
  }
  sql += ` ORDER BY vanished_at ASC`;

  const [pending] = await pool.query(sql, params);

  const results = [];
  const feedCache = new Map();
  const tallies = {
    feedPaused: 0,
    invalidVin: 0,
    nonRetail: 0,
    duplicate: 0,
    pendingReview: 0,
    billed: 0,
    removedUnbilled: 0,
    waiting: 0,
  };

  for (const car of pending || []) {
    try {
      // 1) feed health — pause dealer; do not mark removed_unbilled
      let health = feedCache.get(car.dealership_id);
      if (!health) {
        health = await isDealerFeedHealthy(car.dealership_id, { now });
        feedCache.set(car.dealership_id, health);
      }
      if (!health.healthy && !dryRun) {
        tallies.feedPaused += 1;
        results.push({
          vin: car.vin,
          dealershipId: car.dealership_id,
          billed: false,
          feedPaused: true,
          reason: health.reason || "FEED_UNHEALTHY",
          feedHealth: health,
          pipeline: WORKER_PIPELINE,
          gate: "feed_health",
        });
        continue;
      }

      // 2–6) VIN → non-retail → tier → never twice → bill/pending
      const result = await verifyAndBillVanishedVin({
        dealershipId: car.dealership_id,
        car,
        dryRun,
      });
      results.push({
        vin: car.vin,
        dealershipId: car.dealership_id,
        ...result,
        pipeline: result.pipeline || WORKER_PIPELINE,
      });

      if (result.feedPaused) tallies.feedPaused += 1;
      else if (result.reason === "INVALID_OR_TEMP_VIN") tallies.invalidVin += 1;
      else if (result.reason === "NON_RETAIL_WHOLESALE_OR_LOANER")
        tallies.nonRetail += 1;
      else if (result.duplicate) tallies.duplicate += 1;
      else if (result.pendingReview || result.dryRunWouldPending)
        tallies.pendingReview += 1;
      else if (result.billed || result.dryRunWouldBill) tallies.billed += 1;
      else tallies.waiting += 1;

      if (dryRun) continue;

      // Terminal no-charge: close queue so worker does not loop forever
      if (TERMINAL_NO_CHARGE_REASONS.has(result.reason)) {
        await pool.query(
          `UPDATE vanished_inventory_queue
           SET status = ?
           WHERE dealership_id = ? AND vin = ? AND status = ?`,
          [
            QUEUE_STATUS.REMOVED_UNBILLED,
            car.dealership_id,
            car.vin,
            QUEUE_STATUS.PENDING_SALE_CHECK,
          ]
        );
        tallies.removedUnbilled += 1;
        continue;
      }

      // 14d unmatched / still waiting → removed_unbilled
      if (
        !result.billed &&
        !result.pendingReview &&
        !result.feedPaused &&
        !result.duplicate
      ) {
        const [upd] = await pool.query(
          `UPDATE vanished_inventory_queue
           SET status = ?
           WHERE dealership_id = ?
             AND vin = ?
             AND status = ?
             AND vanished_at <= DATE_SUB(?, INTERVAL ? DAY)`,
          [
            QUEUE_STATUS.REMOVED_UNBILLED,
            car.dealership_id,
            car.vin,
            QUEUE_STATUS.PENDING_SALE_CHECK,
            now,
            unbilledDays,
          ]
        );
        if (upd?.affectedRows) tallies.removedUnbilled += 1;
      }
    } catch (err) {
      results.push({
        vin: car.vin,
        dealershipId: car.dealership_id,
        billed: false,
        reason: "ERROR",
        error: err.message,
        pipeline: WORKER_PIPELINE,
      });
      console.error("[VANISHED-BILL] worker item failed:", err.message);
    }
  }

  return {
    checked: (pending || []).length,
    billed: tallies.billed,
    pendingReview: tallies.pendingReview,
    feedPaused: tallies.feedPaused,
    invalidVin: tallies.invalidVin,
    nonRetail: tallies.nonRetail,
    duplicate: tallies.duplicate,
    removedUnbilled: tallies.removedUnbilled,
    waiting: tallies.waiting,
    dryRun: Boolean(dryRun),
    pipeline: WORKER_PIPELINE,
    results,
  };
}

function autoApprovesOnDate(pendingSince) {
  if (!pendingSince) return null;
  const d = new Date(pendingSince);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + PENDING_AUTO_APPROVE_DAYS);
  return d.toISOString().slice(0, 10);
}

function visitTypeLabel(visitType) {
  const t = String(visitType || "").toUpperCase();
  if (t === "HERE_ARRIVAL") return "HERE";
  if (t === "BOOKED_APPOINTMENT") return "Appt";
  if (t === "STAFF_CLAIM") return "CLAIM";
  return visitType || null;
}

async function approvePendingVanished({ dealershipId, vin }) {
  const vinKey = normalizeVin(vin);
  const [rows] = await pool.query(
    `SELECT * FROM vanished_inventory_queue
     WHERE dealership_id = ? AND vin = ? AND status = ?
     LIMIT 1`,
    [dealershipId, vinKey, QUEUE_STATUS.PENDING_REVIEW]
  );
  const car = rows[0];
  if (!car) {
    return { billed: false, reason: "NOT_PENDING_REVIEW" };
  }
  return verifyAndBillVanishedVin({
    dealershipId,
    car,
    titleTransferConfirmed: true,
    forceApprove: true,
  });
}

/**
 * STEP 6: dealer disputes a pending_review charge (does not void — SA sees "Disputed").
 */
async function disputePendingVanished({
  dealershipId,
  vin,
  actor = null,
  reason = "dealer_dispute",
} = {}) {
  const vinKey = normalizeVin(vin);
  if (!dealershipId || !vinKey) {
    return { disputed: false, reason: "MISSING_INPUT" };
  }
  const [rows] = await pool.query(
    `SELECT id, status, disputed FROM vanished_inventory_queue
     WHERE dealership_id = ? AND vin = ?
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  const car = rows[0];
  if (!car) {
    return { disputed: false, reason: "NOT_FOUND" };
  }
  if (car.status !== QUEUE_STATUS.PENDING_REVIEW) {
    return { disputed: false, reason: "NOT_PENDING_REVIEW", status: car.status };
  }

  await pool.query(
    `UPDATE vanished_inventory_queue
     SET disputed = 1,
         disputed_at = NOW(),
         disputed_by = ?,
         dispute_reason = ?
     WHERE dealership_id = ? AND vin = ? AND status = ?`,
    [
      String(actor || "dealer").slice(0, 128),
      String(reason || "dealer_dispute").slice(0, 255),
      dealershipId,
      vinKey,
      QUEUE_STATUS.PENDING_REVIEW,
    ]
  );

  return {
    disputed: true,
    dealershipId,
    vin: vinKey,
    label: "Disputed",
    reason: String(reason || "dealer_dispute"),
  };
}

async function enrichPendingQueueItem(row) {
  if (!row) return null;
  const dealershipId = row.dealership_id || row.dealershipId;
  const vin = row.vin;
  let match = null;
  try {
    match = await findQualifiedAiLead(dealershipId, row, row.vanished_at);
  } catch {
    /* ignore */
  }
  const decision = match
    ? resolveAttributionOutcome({
        matchType: match.matchType,
        buyerConfirmedPurchase: Boolean(match.buyerConfirmedPurchase),
      })
    : null;
  const pendingSince = row.pending_since || row.updated_at || row.vanished_at;
  const disputed = Number(row.disputed || 0) === 1;
  const attributionSource =
    decision?.attributionSource ||
    (match?.matchType === MATCH_TYPES.VISIT_UNCONFIRMED ||
    match?.matchType === MATCH_TYPES.VISIT_CONFIRMED
      ? SWAP_SOURCE
      : AUTO_SOURCE);

  return {
    id: row.id,
    dealershipId,
    vin,
    stockNumber: row.stock_number || row.stockNumber || "",
    year: row.year,
    make: row.make || "",
    model: row.model || "",
    trim: row.trim_text || row.trim || "",
    price: Number(row.price) || 0,
    vehicleTitle: row.vehicle_title || row.vehicleTitle || "",
    status: row.status,
    paymentStatus: "pending_review",
    pendingBadge: "🟨 Pending",
    pendingReview: true,
    disputed,
    disputedLabel: disputed ? "Disputed" : null,
    disputedAt: row.disputed_at || null,
    disputedBy: row.disputed_by || null,
    disputeReason: row.dispute_reason || null,
    pendingSince,
    autoApprovesOn: autoApprovesOnDate(pendingSince),
    autoApproveAfterDays: PENDING_AUTO_APPROVE_DAYS,
    autoApprovesLabel: (() => {
      const on = autoApprovesOnDate(pendingSince);
      return on ? `Auto-approves on ${on}` : null;
    })(),
    matchType: match?.matchType || null,
    attributionSource,
    sourceBadge: decision?.sourceBadge || sourceBadgeFor(attributionSource),
    attributionTier:
      decision?.attributionTier || match?.attributionTier || null,
    attributionTierLabel:
      decision?.tierLabel ||
      TIER_LABELS[decision?.attributionTier || match?.attributionTier] ||
      null,
    tier: decision?.attributionTier || match?.attributionTier || null,
    tierLabel:
      decision?.tierLabel ||
      TIER_LABELS[decision?.attributionTier || match?.attributionTier] ||
      null,
    verifiedVisitType: match?.verifiedVisitType || null,
    verifiedVisitTypeLabel: visitTypeLabel(match?.verifiedVisitType),
    buyerConfirmedPurchase: Boolean(match?.buyerConfirmedPurchase),
    buyerConfirmedLabel: match?.buyerConfirmedPurchase ? "Yes" : "No",
    leadId: match?.lead?.lead_id || null,
    buyerPhone: match?.lead?.phone || "",
    buyerName: match?.lead?.buyer_name || "",
    vanishedAt: row.vanished_at,
    updatedAt: row.updated_at,
    canApprove: true,
    canDispute: !disputed,
    proofUrl: `/api/dealership/crm/verified-sold/${encodeURIComponent(vin)}/proof`,
    viewProofLabel: "View proof",
  };
}

async function listPendingReview(dealershipId = null, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const offset = (page - 1) * limit;
  const params = [];
  let where = `WHERE status = ?`;
  params.push(QUEUE_STATUS.PENDING_REVIEW);
  if (dealershipId) {
    where += " AND dealership_id = ?";
    params.push(dealershipId);
  }
  if (String(query.disputed || "").trim() === "1") {
    where += " AND disputed = 1";
  }

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM vanished_inventory_queue ${where}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;
  const [rows] = await pool.query(
    `SELECT * FROM vanished_inventory_queue
     ${where}
     ORDER BY disputed DESC, pending_since ASC, vanished_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const items = [];
  for (const row of rows || []) {
    items.push(await enrichPendingQueueItem(row));
  }

  return {
    total,
    items,
    pendingCars: items,
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

/**
 * STEP 6: proof for billed ledger OR pending_review queue (visit type + buyer confirmed).
 */
async function getAttributionProof(dealershipId, vin) {
  const vinKey = normalizeVin(vin);
  const billed = await getLedgerProof(dealershipId, vinKey);
  if (billed) {
    const attributionSource = billed.attributionSource || "";
    const sourceBadge =
      attributionSource === "SWAP_ATTRIBUTED"
        ? SOURCE_BADGES.SWAP_ATTRIBUTED
        : attributionSource === "AUTO_VIN_DROP"
          ? SOURCE_BADGES.AUTO_VIN_DROP
          : sourceBadgeFor(attributionSource);
    const verifiedVisitType =
      billed.verifiedVisitType ||
      billed.proof?.verified_visit_type ||
      null;
    const buyerConfirmedPurchase = Boolean(
      billed.buyerConfirmedPurchase ??
        billed.proof?.buyer_confirmed_purchase
    );
    const attributionTier =
      billed.attributionTier ||
      billed.proof?.attribution_tier ||
      billed.proof?.attributionTier ||
      null;
    const attributionTierLabel =
      billed.attributionTierLabel ||
      billed.proof?.attribution_tier_label ||
      billed.proof?.attributionTierLabel ||
      TIER_LABELS[attributionTier] ||
      null;
    return {
      ...billed,
      sourceBadge,
      attributionTier,
      attributionTierLabel,
      tier: attributionTier,
      tierLabel: attributionTierLabel,
      verifiedVisitType,
      verifiedVisitTypeLabel: visitTypeLabel(verifiedVisitType),
      buyerConfirmedPurchase,
      buyerConfirmedLabel: buyerConfirmedPurchase ? "Yes" : "No",
      fingerprint: billed.sha256Fingerprint,
      viewProof: {
        visitType: visitTypeLabel(verifiedVisitType),
        verifiedVisitType,
        buyerConfirmed: buyerConfirmedLabel(buyerConfirmedPurchase),
        buyerConfirmedPurchase,
        attributionTier,
        attributionTierLabel,
        tier: attributionTier,
        tierLabel: attributionTierLabel,
        vanishedAt: billed.proof?.vanished_from_inventory_at || null,
        firstAiTouchAt: billed.proof?.first_ai_touch_at || null,
        lastAiTouchAt: billed.proof?.last_ai_touch_at || null,
        fingerprint: billed.sha256Fingerprint,
        sourceBadge,
        matchType: billed.matchType || null,
        soldAt: billed.proof?.sold_at || billed.billedAt || null,
      },
    };
  }

  const [rows] = await pool.query(
    `SELECT * FROM vanished_inventory_queue
     WHERE dealership_id = ? AND vin = ? AND status = ?
     LIMIT 1`,
    [dealershipId, vinKey, QUEUE_STATUS.PENDING_REVIEW]
  );
  if (!rows[0]) return null;

  const pending = await enrichPendingQueueItem(rows[0]);
  return {
    dealershipId,
    vin: vinKey,
    paymentStatus: "pending_review",
    pendingReview: true,
    feeUsd: FEE_USD,
    ...pending,
    sha256Fingerprint: null,
    fingerprint: null,
    proofSource: "pending_review",
    proof: {
      dealer_id: dealershipId,
      vin: vinKey,
      vehicle: pending.vehicleTitle,
      fee_usd: FEE_USD,
      attribution_method: pending.attributionSource,
      match_type: pending.matchType,
      attribution_tier: pending.attributionTier,
      attribution_tier_label: pending.attributionTierLabel,
      verified_visit_type: pending.verifiedVisitType,
      buyer_confirmed_purchase: pending.buyerConfirmedPurchase,
      vanished_from_inventory_at:
        pending.vanishedAt instanceof Date
          ? pending.vanishedAt.toISOString()
          : pending.vanishedAt,
    },
    viewProof: {
      visitType: pending.verifiedVisitTypeLabel,
      verifiedVisitType: pending.verifiedVisitType,
      buyerConfirmed: pending.buyerConfirmedLabel,
      buyerConfirmedPurchase: pending.buyerConfirmedPurchase,
      attributionTier: pending.attributionTier,
      attributionTierLabel: pending.attributionTierLabel,
      tier: pending.attributionTier,
      tierLabel: pending.attributionTierLabel,
      vanishedAt: pending.vanishedAt,
      fingerprint: null,
      sourceBadge: pending.sourceBadge,
      matchType: pending.matchType,
      autoApprovesOn: pending.autoApprovesOn,
      disputed: pending.disputed,
      disputedLabel: pending.disputedLabel,
    },
  };
}

function buyerConfirmedLabel(value) {
  return value ? "Yes" : "No";
}

/**
 * Mirror Mark Sold / Sold CSV / SMS into the hash-chained ledger (one billing list).
 * Never doubles: skips if a non-void CHARGE already exists for this VIN.
 */
async function ensureLedgerForManualSale({
  dealershipId,
  vin,
  leadId = null,
  buyerName = "",
  buyerPhone = "",
  vehicleTitle = "",
  attributionSource = SOURCES.MARK_SOLD,
  soldAt = null,
} = {}) {
  const vinKey = normalizeVin(vin);
  if (!dealershipId || !vinKey) {
    return { recorded: false, reason: "missing_input" };
  }
  const [existing] = await pool.query(
    `SELECT id, sha256_fingerprint FROM model31_billing_ledger
     WHERE dealership_id = ?
       AND vin = ?
       AND entry_type = 'CHARGE'
       AND payment_status <> 'disputed_void'
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  if (existing[0]) {
    return {
      recorded: false,
      duplicate: true,
      id: existing[0].id,
      fingerprint: existing[0].sha256_fingerprint,
    };
  }

  const when = soldAt ? new Date(soldAt) : new Date();
  const ledger = await appendLedgerCharge({
    dealershipId,
    leadId,
    vin: vinKey,
    feeUsd: FEE_USD,
    attributionSource: String(attributionSource || SOURCES.MARK_SOLD).toUpperCase(),
    matchType: "vin",
    proofPayload: {
      dealer_id: dealershipId,
      lead_id: leadId,
      buyer_name: buyerName || "",
      buyer_phone: buyerPhone || "",
      vin: vinKey,
      vehicle: vehicleTitle || "",
      fee_usd: FEE_USD,
      attribution_method: String(attributionSource || SOURCES.MARK_SOLD).toUpperCase(),
      match_type: "vin",
      sold_at: when.toISOString(),
    },
    paymentStatus: "invoiced",
  });
  return {
    recorded: true,
    duplicate: false,
    id: ledger.id,
    fingerprint: ledger.fingerprint,
    proof: ledger.proof,
  };
}

/**
 * STEP 8: resolve tier for proof / list.
 * Stored column/proof first; else infer for vanished Auto/Swap paths.
 * Mark Sold / SMS SOLD / Sold CSV → no Tier 1–3 (manual sources).
 */
function resolveStoredAttributionTier({
  attributionTier = null,
  attributionTierLabel = null,
  attributionSource = null,
  matchType = null,
  proof = null,
} = {}) {
  let tier =
    attributionTier ||
    proof?.attribution_tier ||
    proof?.attributionTier ||
    null;
  let label =
    attributionTierLabel ||
    proof?.attribution_tier_label ||
    proof?.attributionTierLabel ||
    null;

  if (!tier) {
    const source = String(attributionSource || "").toUpperCase();
    const match = String(matchType || proof?.match_type || "").toLowerCase();
    if (
      source.includes("AUTO_VIN") ||
      source.includes("VIN_DROP") ||
      match === MATCH_TYPES.VIN ||
      match === MATCH_TYPES.STOCK
    ) {
      // Only infer Tier 1 for vanished auto paths — not Mark Sold / SMS.
      if (
        source.includes("AUTO") ||
        source.includes("VIN_DROP") ||
        source.includes("SWAP")
      ) {
        tier = ATTRIBUTION_TIERS.TIER_1_EXACT_VIN;
      }
    }
    if (!tier && (source.includes("SWAP") || match.includes("visit"))) {
      tier = ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP;
    }
  }

  if (!label && tier) label = TIER_LABELS[tier] || null;
  return { attributionTier: tier || null, attributionTierLabel: label || null };
}

async function getLedgerProof(dealershipId, vin) {
  const vinKey = normalizeVin(vin);
  if (!dealershipId || !vinKey) return null;

  const [rows] = await pool.query(
    `SELECT * FROM model31_billing_ledger
     WHERE dealership_id = ?
       AND vin = ?
       AND entry_type = 'CHARGE'
     ORDER BY billed_at DESC
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  const row = rows[0];
  if (row) {
    let proof = row.proof_json;
    if (typeof proof === "string") {
      try {
        proof = JSON.parse(proof);
      } catch {
        /* keep string */
      }
    }
    const { attributionTier, attributionTierLabel } =
      resolveStoredAttributionTier({
        attributionTier: row.attribution_tier,
        attributionSource: row.attribution_source,
        matchType: row.match_type,
        proof,
      });
    return {
      id: row.id,
      dealershipId: row.dealership_id,
      vin: row.vin,
      leadId: row.lead_id,
      feeUsd: Number(row.fee_usd) || FEE_USD,
      attributionSource: row.attribution_source,
      matchType: row.match_type,
      attributionTier,
      attributionTierLabel,
      tier: attributionTier,
      tierLabel: attributionTierLabel,
      paymentStatus: row.payment_status,
      sha256Fingerprint: row.sha256_fingerprint,
      previousHash: row.previous_hash,
      stripeInvoiceId: row.stripe_invoice_id,
      billedAt: row.billed_at,
      verifiedVisitType:
        proof?.verified_visit_type || proof?.verifiedVisitType || null,
      buyerConfirmedPurchase: Boolean(
        proof?.buyer_confirmed_purchase ?? proof?.buyerConfirmedPurchase
      ),
      proof,
      proofSource: "ledger",
    };
  }

  // Fallback: Mark Sold / Sold CSV rows that predate ledger mirror
  const [attrRows] = await pool.query(
    `SELECT id, dealership_id, vin, vehicle_title, buyer_name, buyer_phone,
            attribution_source, fee_usd, sha256_fingerprint, sold_at, lead_id
     FROM sold_attribution_log
     WHERE dealership_id = ? AND vin = ?
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  const attr = attrRows[0];
  if (!attr) return null;

  // Best-effort: create ledger row so future proof calls are full chain proofs
  try {
    await ensureLedgerForManualSale({
      dealershipId,
      vin: vinKey,
      leadId: attr.lead_id,
      buyerName: attr.buyer_name || "",
      buyerPhone: attr.buyer_phone || "",
      vehicleTitle: attr.vehicle_title || "",
      attributionSource: attr.attribution_source,
      soldAt: attr.sold_at,
    });
    const [again] = await pool.query(
      `SELECT * FROM model31_billing_ledger
       WHERE dealership_id = ? AND vin = ? AND entry_type = 'CHARGE'
       ORDER BY billed_at DESC LIMIT 1`,
      [dealershipId, vinKey]
    );
    if (again[0]) {
      let proof = again[0].proof_json;
      if (typeof proof === "string") {
        try {
          proof = JSON.parse(proof);
        } catch {
          /* keep */
        }
      }
      const attributionTier =
        again[0].attribution_tier ||
        proof?.attribution_tier ||
        proof?.attributionTier ||
        null;
      const attributionTierLabel =
        proof?.attribution_tier_label ||
        proof?.attributionTierLabel ||
        TIER_LABELS[attributionTier] ||
        null;
      return {
        id: again[0].id,
        dealershipId: again[0].dealership_id,
        vin: again[0].vin,
        leadId: again[0].lead_id,
        feeUsd: Number(again[0].fee_usd) || FEE_USD,
        attributionSource: again[0].attribution_source,
        matchType: again[0].match_type,
        attributionTier,
        attributionTierLabel,
        tier: attributionTier,
        tierLabel: attributionTierLabel,
        paymentStatus: again[0].payment_status,
        sha256Fingerprint: again[0].sha256_fingerprint || attr.sha256_fingerprint,
        previousHash: again[0].previous_hash,
        stripeInvoiceId: again[0].stripe_invoice_id,
        billedAt: again[0].billed_at,
        proof,
        proofSource: "ledger_backfill",
      };
    }
  } catch (err) {
    console.error("[PROOF] ledger backfill failed:", err.message);
  }

  return {
    id: attr.id,
    dealershipId: attr.dealership_id,
    vin: attr.vin,
    leadId: attr.lead_id,
    feeUsd: Number(attr.fee_usd) || FEE_USD,
    attributionSource: attr.attribution_source,
    matchType: "vin",
    paymentStatus: "invoiced",
    sha256Fingerprint: attr.sha256_fingerprint || "",
    previousHash: null,
    stripeInvoiceId: null,
    billedAt: attr.sold_at,
    proof: {
      dealer_id: attr.dealership_id,
      vin: attr.vin,
      vehicle: attr.vehicle_title || "",
      buyer_name: attr.buyer_name || "",
      buyer_phone: attr.buyer_phone || "",
      fee_usd: Number(attr.fee_usd) || FEE_USD,
      attribution_method: attr.attribution_source,
      sold_at:
        attr.sold_at instanceof Date
          ? attr.sold_at.toISOString()
          : String(attr.sold_at || ""),
      sha256_fingerprint: attr.sha256_fingerprint || "",
    },
    proofSource: "attribution",
  };
}

/**
 * STEP 7: daily cron — pending_review 7+ days old, not disputed → bill $31.
 */
async function runPendingAutoApproveCron({
  now = new Date(),
  dryRun = false,
} = {}) {
  const days = PENDING_AUTO_APPROVE_DAYS;
  const [rows] = await pool.query(
    `SELECT * FROM vanished_inventory_queue
     WHERE status = ?
       AND COALESCE(disputed, 0) = 0
       AND COALESCE(pending_since, updated_at, vanished_at)
           <= DATE_SUB(?, INTERVAL ? DAY)
     ORDER BY COALESCE(pending_since, vanished_at) ASC`,
    [QUEUE_STATUS.PENDING_REVIEW, now, days]
  );

  const results = [];
  let billed = 0;
  let skipped = 0;

  for (const car of rows || []) {
    if (dryRun) {
      results.push({
        dealershipId: car.dealership_id,
        vin: car.vin,
        billed: false,
        dryRun: true,
        pendingSince: car.pending_since || car.updated_at || car.vanished_at,
      });
      continue;
    }
    try {
      const result = await verifyAndBillVanishedVin({
        dealershipId: car.dealership_id,
        car,
        titleTransferConfirmed: true,
        forceApprove: true,
      });
      if (result.billed) billed += 1;
      else skipped += 1;
      results.push({
        dealershipId: car.dealership_id,
        vin: car.vin,
        ...result,
        autoApproved: Boolean(result.billed),
      });
    } catch (err) {
      skipped += 1;
      results.push({
        dealershipId: car.dealership_id,
        vin: car.vin,
        billed: false,
        reason: err.message || "auto_approve_failed",
      });
      console.error(
        `[PENDING-AUTO] ${car.dealership_id}/${car.vin}:`,
        err.message
      );
    }
  }

  if (billed) {
    console.log(`[PENDING-AUTO] Auto-approved ${billed} pending charge(s).`);
  }

  return {
    checked: (rows || []).length,
    billed,
    skipped,
    dryRun: Boolean(dryRun),
    autoApproveAfterDays: days,
    results,
  };
}

module.exports = {
  AUTO_SOURCE,
  SWAP_SOURCE,
  STACK_RULES,
  WORKER_PIPELINE,
  resolveAttributionOutcome,
  MATCH_TYPES,
  ATTRIBUTION_TIERS,
  TIER_LABELS,
  OUTCOMES,
  VALID_RETAIL_VIN_RE,
  NON_RETAIL_KEYWORDS_RE,
  isValidRetailVin,
  isNonRetailUnit,
  isDealerFeedHealthy,
  isAlreadyBilled,
  checkVinTitleSold,
  findQualifiedAiLead,
  verifyAndBillVanishedVin,
  runVanishedVinBillingWorker,
  runPendingAutoApproveCron,
  approvePendingVanished,
  disputePendingVanished,
  voidLedgerCharge,
  listPendingReview,
  getLedgerProof,
  getAttributionProof,
  resolveStoredAttributionTier,
  autoApprovesOnDate,
  visitTypeLabel,
  appendLedgerCharge,
  ensureLedgerForManualSale,
};
