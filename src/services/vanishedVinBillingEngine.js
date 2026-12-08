/**
 * Vanished VIN billing engine (Node).
 * STEP 0 / STEP 5: swap-aware attribution — VIN/stock, visit±confirm, model → bill or pending_review.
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
  OUTCOMES,
  SOURCE_BADGES,
  resolveAttributionOutcome,
  sourceBadgeFor,
  STACK_RULES,
} = require("./attributionBillingRules");

const GENESIS_HASH = "GENESIS_00000000000000000000000000000000";

const AUTO_SOURCE = SOURCES.AUTO_VIN_DROP || "AUTO_VIN_DROP";
const SWAP_SOURCE = SOURCES.SWAP_ATTRIBUTED || "SWAP_ATTRIBUTED";

function ledgerId() {
  return `mbl_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function sha256Json(payload) {
  return createHash("sha256")
    .update(JSON.stringify(payload, Object.keys(payload).sort()), "utf8")
    .digest("hex");
}

async function getLastChainHash() {
  const [rows] = await pool.query(
    `SELECT sha256_fingerprint FROM model31_billing_ledger
     ORDER BY billed_at DESC, created_at DESC
     LIMIT 1`
  );
  return rows[0]?.sha256_fingerprint || GENESIS_HASH;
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

function attachVisit(phone, visitsByPhone) {
  const key = normalizePhone(phone) || String(phone || "").trim();
  if (!key) return null;
  const list = visitsByPhone.get(key) || [];
  if (!list.length) return null;
  // Prefer confirmed, then most recent
  return [...list].sort((a, b) => {
    const conf =
      Number(b.buyer_confirmed_purchase) - Number(a.buyer_confirmed_purchase);
    if (conf) return conf;
    return new Date(b.visited_at) - new Date(a.visited_at);
  })[0];
}

function packMatch({ matchType, lead, visit = null, buyerConfirmedPurchase = false }) {
  return {
    matchType,
    lead,
    visit: visit || null,
    verifiedVisitType: visit?.visit_type || null,
    buyerConfirmedPurchase: Boolean(
      buyerConfirmedPurchase || Number(visit?.buyer_confirmed_purchase) === 1
    ),
  };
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

async function findLeadByPhone(dealershipId, phone) {
  const normalized = normalizePhone(phone) || String(phone || "").trim();
  if (!normalized) return null;
  const [rows] = await pool.query(
    `SELECT id AS lead_id,
            customer_phone AS phone,
            customer_name AS buyer_name,
            buyer_tier,
            vehicle AS vehicle_interest,
            status AS lead_status
     FROM leads
     WHERE dealership_id = ?
       AND customer_phone = ?
     ORDER BY updated_at DESC
     LIMIT 1`,
    [dealershipId, normalized]
  );
  if (!rows[0]) {
    return {
      lead_id: null,
      phone: normalized,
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
    ...rows[0],
    first_ai_touch: null,
    last_ai_touch: null,
    total_messages: 0,
  };
}

/**
 * STEP 5: Find attribution match in the 30 days before vanished_at.
 * Priority: VIN/stock → visit+confirmed → model → visit unconfirmed.
 * Prefer buyer-confirmed leads. One buyer = one charge (skip already-billed leads).
 * Returns { matchType, lead, visit, verifiedVisitType, buyerConfirmedPurchase }
 */
async function findQualifiedAiLead(dealershipId, car, vanishedAt) {
  const when =
    vanishedAt instanceof Date ? vanishedAt : new Date(vanishedAt || Date.now());
  const windowStart = new Date(
    when.getTime() - ATTRIBUTION_WINDOW_DAYS * 24 * 60 * 60 * 1000
  );
  const vin = normalizeVin(car.vin);
  const stock = String(car.stock_number || car.stockNumber || "")
    .trim()
    .toUpperCase();
  const model = String(car.model || "").trim();
  const vinTail = vin.length >= 6 ? vin.slice(-6) : vin;

  const [visitRows] = await pool.query(
    `SELECT id, customer_phone, visit_type, vehicle_discussed,
            buyer_confirmed_purchase, checkin_sent, visited_at
     FROM verified_showroom_visits
     WHERE dealership_id = ?
       AND visited_at BETWEEN ? AND ?
     ORDER BY buyer_confirmed_purchase DESC, visited_at DESC`,
    [dealershipId, windowStart, when]
  );

  const visitsByPhone = new Map();
  for (const v of visitRows || []) {
    const key =
      normalizePhone(v.customer_phone) || String(v.customer_phone || "").trim();
    if (!key) continue;
    if (!visitsByPhone.has(key)) visitsByPhone.set(key, []);
    visitsByPhone.get(key).push(v);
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

  let bestVin = null;
  let bestStock = null;
  let bestModel = null;
  let bestVisitConfirmed = null;
  let bestVisitUnconfirmed = null;

  for (const row of rows || []) {
    if (await leadAlreadyCharged(dealershipId, row.lead_id)) continue;

    const visit = attachVisit(row.phone, visitsByPhone);
    const interest = String(row.vehicle_interest || "").toUpperCase();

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
    const hay = `${interest}\n${msgText}`;

    const vinHit =
      (vin && hay.includes(vin)) || (vinTail && hay.includes(vinTail));
    const stockHit = stock && hay.includes(stock);

    if (vinHit && !bestVin) {
      bestVin = packMatch({
        matchType: MATCH_TYPES.VIN,
        lead: row,
        visit,
        buyerConfirmedPurchase: Boolean(visit?.buyer_confirmed_purchase),
      });
    } else if (stockHit && !bestStock) {
      bestStock = packMatch({
        matchType: MATCH_TYPES.STOCK,
        lead: row,
        visit,
        buyerConfirmedPurchase: Boolean(visit?.buyer_confirmed_purchase),
      });
    } else if (
      !bestModel &&
      model &&
      model.length >= 3 &&
      hay.includes(model.toUpperCase())
    ) {
      bestModel = packMatch({
        matchType: MATCH_TYPES.MODEL,
        lead: row,
        visit,
        buyerConfirmedPurchase: Boolean(visit?.buyer_confirmed_purchase),
      });
    }

    // Visit on an AI-engaged lead (swap: chat Honda, buy Jeep)
    if (visit) {
      const confirmed = Number(visit.buyer_confirmed_purchase) === 1;
      if (confirmed && !bestVisitConfirmed) {
        bestVisitConfirmed = packMatch({
          matchType: MATCH_TYPES.VISIT_CONFIRMED,
          lead: row,
          visit,
          buyerConfirmedPurchase: true,
        });
      } else if (!confirmed && !bestVisitUnconfirmed) {
        bestVisitUnconfirmed = packMatch({
          matchType: MATCH_TYPES.VISIT_UNCONFIRMED,
          lead: row,
          visit,
          buyerConfirmedPurchase: false,
        });
      }
    }
  }

  // Visit-only buyers (HERE/appt/CLAIM without 2+ AI messages still qualify for swap)
  for (const [phone, list] of visitsByPhone.entries()) {
    const visit = attachVisit(phone, visitsByPhone) || list[0];
    if (!visit) continue;
    const lead = await findLeadByPhone(dealershipId, phone);
    if (lead?.lead_id && (await leadAlreadyCharged(dealershipId, lead.lead_id))) {
      continue;
    }
    // Skip if this phone already covered via AI loop above
    const alreadyAi = (rows || []).some(
      (r) =>
        (normalizePhone(r.phone) || r.phone) === phone &&
        Number(r.total_messages || 0) >= 2
    );
    if (alreadyAi) continue;

    const confirmed = Number(visit.buyer_confirmed_purchase) === 1;
    if (confirmed && !bestVisitConfirmed) {
      bestVisitConfirmed = packMatch({
        matchType: MATCH_TYPES.VISIT_CONFIRMED,
        lead,
        visit,
        buyerConfirmedPurchase: true,
      });
    } else if (!confirmed && !bestVisitUnconfirmed) {
      bestVisitUnconfirmed = packMatch({
        matchType: MATCH_TYPES.VISIT_UNCONFIRMED,
        lead,
        visit,
        buyerConfirmedPurchase: false,
      });
    }
  }

  // Prefer confirmed visit over model-only when ranking visit vs model
  return (
    bestVin ||
    bestStock ||
    bestVisitConfirmed ||
    bestModel ||
    bestVisitUnconfirmed ||
    null
  );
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
  const previousHash = await getLastChainHash();
  const billedAt = new Date().toISOString();
  const payload = {
    ...proofPayload,
    previous_hash: previousHash,
    billed_at: billedAt,
  };
  const fingerprint = sha256Json(payload);
  payload.sha256_fingerprint = fingerprint;

  const id = ledgerId();
  await pool.query(
    `INSERT INTO model31_billing_ledger
      (id, dealership_id, lead_id, vin, fee_usd, attribution_source, match_type,
       proof_json, previous_hash, sha256_fingerprint, payment_status, entry_type, billed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CHARGE', NOW())`,
    [
      id,
      dealershipId,
      leadId || null,
      normalizeVin(vin),
      feeUsd,
      attributionSource,
      matchType,
      JSON.stringify(payload),
      previousHash,
      fingerprint,
      paymentStatus,
    ]
  );

  return { id, fingerprint, previousHash, proof: payload };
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
  const [rows] = await pool.query(
    `SELECT * FROM model31_billing_ledger
     WHERE dealership_id = ?
       AND vin = ?
       AND entry_type = 'CHARGE'
       AND payment_status <> 'disputed_void'
     ORDER BY billed_at DESC
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  const charge = rows[0];
  if (!charge) {
    return { voided: false, reason: "NO_CHARGE_FOUND" };
  }

  const previousHash = await getLastChainHash();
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
  await pool.query(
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
}

/**
 * STEP C: verify + bill one vanished car.
 */
async function verifyAndBillVanishedVin({
  dealershipId,
  car,
  titleTransferConfirmed = null,
  forceApprove = false,
} = {}) {
  if (!dealershipId || !car?.vin) {
    return { billed: false, reason: "MISSING_INPUT" };
  }

  const vin = normalizeVin(car.vin);
  const vanishedAt = car.vanished_at || car.vanishedAt || new Date();

  const dup = await isAlreadyBilled(dealershipId, vin);
  if (dup.billed) {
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
    return {
      billed: false,
      duplicate: true,
      reason: dup.reason,
      source: dup.source || null,
      fingerprint: dup.fingerprint || null,
      attributionId: dup.attributionId || null,
      ledgerId: dup.ledgerId || null,
    };
  }

  let title = titleTransferConfirmed;
  let titleMeta = null;
  if (title === null || title === undefined) {
    titleMeta = await checkVinTitleSold(vin, vanishedAt);
    title = Boolean(titleMeta.sold);
  }
  if (!title && !forceApprove) {
    return {
      billed: false,
      reason: "NOT_RETAIL_SOLD_OR_STILL_PENDING",
      titleCheck: titleMeta,
    };
  }

  const match = await findQualifiedAiLead(dealershipId, car, vanishedAt);
  if (!match) {
    return { billed: false, reason: "NO_QUALIFIED_30_DAY_AI_LEAD" };
  }

  // STEP 0 / STEP 5: model-only / unconfirmed visit → pending review (not auto $31)
  const decision = resolveAttributionOutcome({
    matchType: match.matchType,
    buyerConfirmedPurchase: Boolean(match.buyerConfirmedPurchase),
  });
  const attributionSource =
    decision.attributionSource ||
    (match.matchType === MATCH_TYPES.VISIT_CONFIRMED ||
    match.matchType === MATCH_TYPES.VISIT_UNCONFIRMED
      ? SWAP_SOURCE
      : AUTO_SOURCE);

  const visitProof = {
    verified_visit_type: match.verifiedVisitType || match.visit?.visit_type || null,
    buyer_confirmed_purchase: Boolean(match.buyerConfirmedPurchase),
    visit_id: match.visit?.id || null,
    vehicle_discussed: match.visit?.vehicle_discussed || null,
  };

  if (decision.outcome === OUTCOMES.PENDING_REVIEW && !forceApprove) {
    await pool.query(
      `UPDATE vanished_inventory_queue
       SET status = ?,
           pending_since = COALESCE(pending_since, NOW())
       WHERE dealership_id = ? AND vin = ?`,
      [QUEUE_STATUS.PENDING_REVIEW, dealershipId, vin]
    );
    const pendingSince = new Date();
    return {
      billed: false,
      reason: decision.reason,
      matchType: match.matchType,
      leadId: match.lead?.lead_id || null,
      pendingReview: true,
      sourceBadge: decision.sourceBadge,
      attributionSource,
      autoApproveAfterDays: decision.autoApproveAfterDays,
      autoApprovesOn: autoApprovesOnDate(pendingSince),
      verifiedVisitType: visitProof.verified_visit_type,
      buyerConfirmedPurchase: visitProof.buyer_confirmed_purchase,
      stack: STACK_RULES,
    };
  }
  if (decision.outcome === OUTCOMES.NO_CHARGE && !forceApprove) {
    return {
      billed: false,
      reason: decision.reason || "NO_QUALIFIED_MATCH",
      matchType: match.matchType || MATCH_TYPES.NONE,
    };
  }

  const leadId = match.lead?.lead_id || null;
  const transcript = leadId ? await loadTranscript(leadId) : [];
  const transcriptSha = createHash("sha256")
    .update(JSON.stringify(transcript))
    .digest("hex");

  const vehicleTitle =
    car.vehicle_title ||
    car.vehicleTitle ||
    [car.year, car.make, car.model].filter(Boolean).join(" ").trim() ||
    vin;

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

  // One billing list: also write sold_attribution_log (unique dealer+vin)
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
    sha256Fingerprint: ledger.fingerprint,
    fingerprint: ledger.fingerprint,
    ledgerId: ledger.id,
    attributionId: attr.id || null,
    matchType: match.matchType,
    leadId,
    attributionSource,
    sourceBadge: decision.sourceBadge,
    verifiedVisitType: visitProof.verified_visit_type,
    buyerConfirmedPurchase: visitProof.buyer_confirmed_purchase,
    proof: ledger.proof,
    duplicate: Boolean(attr.duplicate),
  };
}

/**
 * STEP D worker: pending 72h+ → bill; 14d no sale → removed_unbilled.
 */
async function runVanishedVinBillingWorker({
  now = new Date(),
  minAgeHours = 72,
  unbilledDays = 14,
} = {}) {
  const [pending] = await pool.query(
    `SELECT *
     FROM vanished_inventory_queue
     WHERE status = ?
       AND vanished_at <= DATE_SUB(?, INTERVAL ? HOUR)`,
    [QUEUE_STATUS.PENDING_SALE_CHECK, now, minAgeHours]
  );

  const results = [];
  for (const car of pending || []) {
    try {
      const result = await verifyAndBillVanishedVin({
        dealershipId: car.dealership_id,
        car,
      });
      results.push({ vin: car.vin, ...result });

      if (!result.billed && !result.pendingReview) {
        await pool.query(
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
      }
    } catch (err) {
      results.push({ vin: car.vin, billed: false, reason: "ERROR", error: err.message });
      console.error("[VANISHED-BILL] worker item failed:", err.message);
    }
  }

  return {
    checked: (pending || []).length,
    billed: results.filter((r) => r.billed).length,
    pendingReview: results.filter((r) => r.pendingReview).length,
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
    return {
      ...billed,
      sourceBadge,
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
    return {
      id: row.id,
      dealershipId: row.dealership_id,
      vin: row.vin,
      leadId: row.lead_id,
      feeUsd: Number(row.fee_usd) || FEE_USD,
      attributionSource: row.attribution_source,
      matchType: row.match_type,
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
      return {
        id: again[0].id,
        dealershipId: again[0].dealership_id,
        vin: again[0].vin,
        leadId: again[0].lead_id,
        feeUsd: Number(again[0].fee_usd) || FEE_USD,
        attributionSource: again[0].attribution_source,
        matchType: again[0].match_type,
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
  resolveAttributionOutcome,
  MATCH_TYPES,
  OUTCOMES,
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
  autoApprovesOnDate,
  visitTypeLabel,
  appendLedgerCharge,
  ensureLedgerForManualSale,
};
