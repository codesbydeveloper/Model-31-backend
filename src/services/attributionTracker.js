/**
 * STEP 2–4: Showroom visit attribution tracker (Node + MySQL).
 * Saves HERE / booked appointment / staff CLAIM visits (max 1 per phone+type per day).
 * STEP 3: 3-day post-visit check-in SMS (TCPA: customer TZ 8AM–9PM, STOP from MySQL).
 * STEP 4: inbound "yes / bought / drove home" → buyer_confirmed_purchase; pending → billed.
 */
const { randomUUID } = require("crypto");
const pool = require("../config/database");
const { normalizePhone } = require("../utils/smsPhone");
const { decryptToken } = require("../utils/tokenCrypto");
const { sendSms } = require("./smsCarrierService");
const {
  tcpaConsentGuard,
  resolveCustomerTimezone,
} = require("./tcpaConsentGuard");
const { isQuietHours } = require("../utils/dealerClock");
const Conversation = require("../models/Conversation");
const { isAiPaused } = require("./aiAuthorizationService");

/** Client STEP 1 names: sms_here_checkin + post_visit_sms_confirmed (stored as-is). */
const VISIT_TYPES = {
  HERE_ARRIVAL: "sms_here_checkin",
  SMS_HERE_CHECKIN: "sms_here_checkin",
  BOOKED_APPOINTMENT: "BOOKED_APPOINTMENT",
  STAFF_CLAIM: "STAFF_CLAIM",
  /** STEP 5: curiosity / “I bought…” SMS → unlocks Tier 2 later */
  POST_VISIT_SMS_CONFIRMED: "post_visit_sms_confirmed",
};

const CHECKIN_BODY =
  "just checking in from the dealership—did our team get you taken care of on your new ride, or are you still looking?";

const BOUGHT_PATTERN =
  /\b(yes|yeah|yep|bought|purchased|picked\s+(it|her|him\s+)?up|drove\s+home|got\s+it|closed|signed|took\s+delivery|took\s+the|ended\s+up\s+(taking|with|getting|buying)|grabbed|got\s+the)\b/i;
const NEGATIVE_PATTERN =
  /\b(no|not\s+yet|still\s+looking|passed|didn'?t|haven'?t)\b/i;

/** Pull a short vehicle hint from purchase replies ("…taking the Mazda"). */
function extractVehicleFromPurchaseReply(body) {
  const text = String(body || "").trim();
  if (!text) return null;
  const m = text.match(
    /\b(?:taking|took|bought|grabbed|got|picked\s+up|with)\s+(?:the\s+|a\s+|an\s+)?([A-Za-z0-9][A-Za-z0-9\s-]{1,40}?)(?:[.!?,]|$)/i
  );
  if (!m) return null;
  const vehicle = String(m[1] || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 191);
  return vehicle || null;
}

function newVisitId() {
  return `vsv_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/** Map legacy + client visit type strings to the stored canonical value. */
function canonicalizeVisitType(visitType) {
  const raw = String(visitType || "").trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (
    upper === "SMS_HERE_CHECKIN" ||
    upper === "HERE_ARRIVAL" ||
    upper === "HERE" ||
    raw === VISIT_TYPES.SMS_HERE_CHECKIN
  ) {
    return VISIT_TYPES.SMS_HERE_CHECKIN;
  }
  if (
    upper === "POST_VISIT_SMS_CONFIRMED" ||
    raw === VISIT_TYPES.POST_VISIT_SMS_CONFIRMED
  ) {
    return VISIT_TYPES.POST_VISIT_SMS_CONFIRMED;
  }
  if (upper === "BOOKED_APPOINTMENT") return VISIT_TYPES.BOOKED_APPOINTMENT;
  if (upper === "STAFF_CLAIM") return VISIT_TYPES.STAFF_CLAIM;
  const allowed = new Set(Object.values(VISIT_TYPES));
  return allowed.has(raw) ? raw : null;
}

function classifyCheckInReply(body) {
  const text = String(body || "").trim();
  if (!text) return "other";
  const bought = BOUGHT_PATTERN.test(text);
  const negative = NEGATIVE_PATTERN.test(text);
  // "No, I ended up buying the Mazda" = purchase confirm (not a soft no).
  if (bought && negative) return "yes";
  if (bought) return "yes";
  if (negative) return "no";
  return "other";
}

function normalizeVisitPhone(value) {
  return normalizePhone(value) || String(value || "").trim();
}

/**
 * STEP 2: record one verified showroom visit.
 * Max 1 row per (dealership, phone, visit_type, calendar day).
 */
async function recordVerifiedShowroomVisit({
  dealershipId,
  customerPhone,
  visitType,
  vehicleDiscussed = null,
  visitedAt = null,
} = {}) {
  if (!dealershipId) {
    return { recorded: false, reason: "missing_dealership" };
  }
  const phone = normalizeVisitPhone(customerPhone);
  if (!phone) {
    return { recorded: false, reason: "missing_phone" };
  }
  const rawType = String(visitType || "").trim();
  const type = canonicalizeVisitType(rawType);
  if (!type) {
    return { recorded: false, reason: "invalid_visit_type" };
  }

  const when = visitedAt ? new Date(visitedAt) : new Date();
  if (Number.isNaN(when.getTime())) {
    return { recorded: false, reason: "invalid_visited_at" };
  }

  const [existing] = await pool.query(
    `SELECT id, visited_at, vehicle_discussed, checkin_sent, buyer_confirmed_purchase
     FROM verified_showroom_visits
     WHERE dealership_id = ?
       AND customer_phone = ?
       AND visit_type = ?
       AND DATE(visited_at) = DATE(?)
     LIMIT 1`,
    [dealershipId, phone, type, when]
  );

  if (existing[0]) {
    // Optional: enrich vehicle_discussed if previously empty
    if (
      vehicleDiscussed &&
      !String(existing[0].vehicle_discussed || "").trim()
    ) {
      await pool.query(
        `UPDATE verified_showroom_visits
         SET vehicle_discussed = ?
         WHERE id = ?`,
        [String(vehicleDiscussed).trim().slice(0, 191), existing[0].id]
      );
    }
    return {
      recorded: false,
      duplicate: true,
      id: existing[0].id,
      visitType: type,
      customerPhone: phone,
    };
  }

  const id = newVisitId();
  const vehicle = vehicleDiscussed
    ? String(vehicleDiscussed).trim().slice(0, 191)
    : null;

  await pool.query(
    `INSERT INTO verified_showroom_visits
      (id, dealership_id, customer_phone, visit_type, vehicle_discussed, visited_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, dealershipId, phone, type, vehicle, when]
  );

  return {
    recorded: true,
    duplicate: false,
    id,
    visitType: type,
    customerPhone: phone,
    vehicleDiscussed: vehicle,
    visitedAt: when,
  };
}

async function loadSmsAccount(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_profile_id, sms_status
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  const row = rows[0];
  if (!row?.sms_provider || !row?.sms_phone_number || !row?.sms_auth_token) {
    return null;
  }
  if (String(row.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED") {
    return null;
  }
  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch {
    return null;
  }
  if (!authToken) return null;
  return {
    dealershipId: row.id,
    dealershipName: row.name || "Dealership",
    timezone: row.timezone || "America/New_York",
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid,
    authToken,
    phoneNumber: row.sms_phone_number,
    carrierProfileId: row.sms_profile_id || null,
  };
}

async function findLeadForPhone(dealershipId, phone) {
  const [rows] = await pool.query(
    `SELECT id, customer_name, customer_phone, timezone, opted_out, tcpa_consent_status
     FROM leads
     WHERE dealership_id = ?
       AND customer_phone = ?
     ORDER BY updated_at DESC
     LIMIT 1`,
    [dealershipId, phone]
  );
  return rows[0] || null;
}

function buildCheckInMessage(firstName) {
  const name = String(firstName || "there").trim() || "there";
  return `Hey ${name}, ${CHECKIN_BODY}`;
}

async function markBuyerCheckInSent(dealershipId, phone) {
  await pool.query(
    `UPDATE verified_showroom_visits
     SET checkin_sent = 1
     WHERE dealership_id = ?
       AND customer_phone = ?
       AND checkin_sent = 0`,
    [dealershipId, phone]
  );
}

/**
 * STEP 3: daily/hourly cron — 3–5 days after a visit, send one check-in text per buyer.
 * TCPA: customer timezone via tcpaConsentGuard (8AM–9PM), STOP from sms_opt_outs MySQL.
 */
async function runPostVisitCheckInCron({
  now = new Date(),
  dryRun = false,
} = {}) {
  if (await isAiPaused()) {
    return { sent: 0, skipped: 0, paused: true, reason: "AI_AUTOMATION_PAUSED" };
  }

  const [candidates] = await pool.query(
    `SELECT v.id, v.dealership_id, v.customer_phone, v.visited_at, v.visit_type
     FROM verified_showroom_visits v
     WHERE v.checkin_sent = 0
       AND v.visited_at <= DATE_SUB(?, INTERVAL 3 DAY)
       AND v.visited_at >= DATE_SUB(?, INTERVAL 5 DAY)
       AND NOT EXISTS (
         SELECT 1 FROM verified_showroom_visits x
         WHERE x.dealership_id = v.dealership_id
           AND x.customer_phone = v.customer_phone
           AND x.checkin_sent = 1
       )
     ORDER BY v.visited_at ASC`,
    [now, now]
  );

  const seen = new Set();
  let sent = 0;
  let skipped = 0;
  const results = [];

  for (const row of candidates || []) {
    const key = `${row.dealership_id}|${row.customer_phone}`;
    if (seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);

    const phone = row.customer_phone;
    const dealershipId = row.dealership_id;
    const lead = await findLeadForPhone(dealershipId, phone);
    const leadId = lead?.id || null;
    const firstName = String(lead?.customer_name || "there")
      .trim()
      .split(/\s+/)[0];
    const body = buildCheckInMessage(firstName);

    // STOP from MySQL
    const [optRows] = await pool.query(
      `SELECT 1 AS opted FROM sms_opt_outs
       WHERE dealership_id = ? AND phone_number = ?
       LIMIT 1`,
      [dealershipId, phone]
    );
    if (optRows[0] || Number(lead?.opted_out || 0) === 1) {
      await markBuyerCheckInSent(dealershipId, phone);
      skipped += 1;
      results.push({ dealershipId, phone, sent: false, reason: "OPTED_OUT" });
      continue;
    }

    let timezone = null;
    if (dryRun) {
      // Test path: customer TZ quiet hours only (no live carrier / A2P)
      timezone = await resolveCustomerTimezone({
        lead,
        phone,
        dealerTimeZone: "America/New_York",
      });
      if (isQuietHours(timezone, now)) {
        skipped += 1;
        results.push({
          dealershipId,
          phone,
          sent: false,
          reason: "QUIET_HOURS",
          timezone,
        });
        continue;
      }
    } else {
      // Live: full TCPA (customer TZ 8AM–9PM, STOP, consent, A2P)
      const guard = await tcpaConsentGuard({
        dealershipId,
        leadId,
        phone,
        path: "post_visit_checkin",
        now,
      });
      timezone = guard.timezone || null;
      if (!guard.allowed) {
        if (guard.reason === "OPTED_OUT" || guard.reason === "NO_CONSENT") {
          await markBuyerCheckInSent(dealershipId, phone);
        }
        skipped += 1;
        results.push({
          dealershipId,
          phone,
          sent: false,
          reason: guard.reason || "tcpa_blocked",
          timezone,
        });
        continue;
      }

      const account = await loadSmsAccount(dealershipId);
      if (!account) {
        skipped += 1;
        results.push({
          dealershipId,
          phone,
          sent: false,
          reason: "sms_not_connected",
        });
        continue;
      }

      try {
        await sendSms(account, { to: phone, body });
        if (leadId) {
          await Conversation.createMessage({
            leadId,
            senderType: "AI",
            message: body,
            channel: "sms",
          });
        }
      } catch (err) {
        skipped += 1;
        results.push({
          dealershipId,
          phone,
          sent: false,
          reason: err.message || "send_failed",
        });
        console.error("[CHECKIN] SMS failed:", err.message);
        continue;
      }
    }

    await markBuyerCheckInSent(dealershipId, phone);
    sent += 1;
    results.push({
      dealershipId,
      phone,
      leadId,
      sent: true,
      dryRun: Boolean(dryRun),
      body,
      timezone,
    });
  }

  return {
    candidates: (candidates || []).length,
    buyersConsidered: seen.size,
    sent,
    skipped,
    results,
  };
}

/**
 * STEP 4: pending_review queue rows for this buyer → bill $31 (same as Super Admin Approve).
 */
async function promotePendingChargesForBuyer({
  dealershipId,
  customerPhone,
  leadId = null,
} = {}) {
  const phone = normalizeVisitPhone(customerPhone);
  if (!dealershipId || !phone) return [];

  const {
    approvePendingVanished,
    findQualifiedAiLead,
  } = require("./vanishedVinBillingEngine");
  const { QUEUE_STATUS } = require("./vanishedInventoryService");

  const [pending] = await pool.query(
    `SELECT * FROM vanished_inventory_queue
     WHERE dealership_id = ?
       AND status = ?`,
    [dealershipId, QUEUE_STATUS.PENDING_REVIEW]
  );

  const billed = [];
  for (const car of pending || []) {
    let linked = false;
    try {
      const match = await findQualifiedAiLead(
        dealershipId,
        car,
        car.vanished_at
      );
      if (match?.lead) {
        const matchPhone = normalizeVisitPhone(match.lead.phone);
        if (leadId && match.lead.lead_id === leadId) linked = true;
        if (matchPhone && matchPhone === phone) linked = true;
      }
    } catch (err) {
      console.error("[CHECKIN] pending match failed:", err.message);
    }
    if (!linked) continue;

    try {
      const result = await approvePendingVanished({
        dealershipId,
        vin: car.vin,
      });
      billed.push({ vin: car.vin, ...result });
    } catch (err) {
      billed.push({
        vin: car.vin,
        billed: false,
        reason: err.message || "approve_failed",
      });
      console.error("[CHECKIN] pending → billed failed:", err.message);
    }
  }

  return billed;
}

/**
 * STEP 4: after STOP check — read check-in reply.
 * "yes / bought / drove home" → buyer_confirmed_purchase = 1 + pending → billed
 * "no / not yet / still looking" → nothing
 *
 * STEP 5: if no prior check-in visit, "I took the Mazda" / bought / picked up
 * → insert POST_VISIT_SMS_CONFIRMED (Tier 2 can bill later).
 */
async function handleCheckInPurchaseConfirmation({
  dealershipId,
  customerPhone,
  body,
  leadId = null,
  now = new Date(),
} = {}) {
  const phone = normalizeVisitPhone(customerPhone);
  if (!dealershipId || !phone) {
    return { handled: false, confirmed: false, reason: "missing_input" };
  }

  const intent = classifyCheckInReply(body);
  if (intent === "no") {
    return { handled: false, confirmed: false, reason: "negative_reply" };
  }
  if (intent !== "yes") {
    return { handled: false, confirmed: false, reason: "not_confirmation" };
  }

  const vehicleHint = extractVehicleFromPurchaseReply(body);

  const [recent] = await pool.query(
    `SELECT id FROM verified_showroom_visits
     WHERE dealership_id = ?
       AND customer_phone = ?
       AND checkin_sent = 1
       AND buyer_confirmed_purchase = 0
       AND visited_at >= DATE_SUB(?, INTERVAL 30 DAY)
     ORDER BY visited_at DESC
     LIMIT 1`,
    [dealershipId, phone, now]
  );

  if (recent[0]) {
    await pool.query(
      `UPDATE verified_showroom_visits
       SET buyer_confirmed_purchase = 1,
           vehicle_discussed = COALESCE(NULLIF(TRIM(vehicle_discussed), ''), ?)
       WHERE dealership_id = ?
         AND customer_phone = ?
         AND checkin_sent = 1
         AND buyer_confirmed_purchase = 0
         AND visited_at >= DATE_SUB(?, INTERVAL 30 DAY)`,
      [vehicleHint, dealershipId, phone, now]
    );

    const billed = await promotePendingChargesForBuyer({
      dealershipId,
      customerPhone: phone,
      leadId,
    });

    return {
      handled: true,
      confirmed: true,
      reason: "buyer_confirmed",
      visitId: recent[0].id,
      visitType: null,
      billed,
      billedCount: billed.filter((r) => r.billed).length,
    };
  }

  // STEP 5: no prior visit / check-in — create SMS-confirmed visit for Tier 2
  let vehicleDiscussed = vehicleHint;
  if (!vehicleDiscussed && leadId) {
    const [leadRows] = await pool.query(
      `SELECT vehicle FROM leads WHERE id = ? LIMIT 1`,
      [leadId]
    );
    vehicleDiscussed = String(leadRows[0]?.vehicle || "").trim() || null;
  }

  const visit = await recordVerifiedShowroomVisit({
    dealershipId,
    customerPhone: phone,
    visitType: VISIT_TYPES.POST_VISIT_SMS_CONFIRMED,
    vehicleDiscussed,
    visitedAt: now,
  });

  if (visit.id) {
    await pool.query(
      `UPDATE verified_showroom_visits
       SET buyer_confirmed_purchase = 1,
           checkin_sent = 1
       WHERE id = ?`,
      [visit.id]
    );
  }

  const billed = await promotePendingChargesForBuyer({
    dealershipId,
    customerPhone: phone,
    leadId,
  });

  return {
    handled: true,
    confirmed: true,
    reason: "post_visit_sms_confirmed",
    visitId: visit.id || null,
    visitType: VISIT_TYPES.POST_VISIT_SMS_CONFIRMED,
    recorded: Boolean(visit.recorded),
    duplicate: Boolean(visit.duplicate),
    vehicleDiscussed: vehicleDiscussed || null,
    billed,
    billedCount: billed.filter((r) => r.billed).length,
  };
}

module.exports = {
  VISIT_TYPES,
  canonicalizeVisitType,
  normalizeVisitPhone,
  recordVerifiedShowroomVisit,
  runPostVisitCheckInCron,
  buildCheckInMessage,
  classifyCheckInReply,
  extractVehicleFromPurchaseReply,
  handleCheckInPurchaseConfirmation,
  promotePendingChargesForBuyer,
};
