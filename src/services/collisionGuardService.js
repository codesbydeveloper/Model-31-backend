/**
 * STEP 8: Human–AI Collision Guard (48h) — MySQL (no Redis).
 * CLAIM/RESUME, email-domain pause, HERE/appt pause, 48h auto-rescue.
 */
const { randomUUID } = require("crypto");
const pool = require("../config/database");
const Conversation = require("../models/Conversation");
const { normalizePhone, formatDisplayPhone } = require("../utils/smsPhone");
const { parseAlertPhones } = require("./smsSoldCommandService");
const { decryptToken } = require("../utils/tokenCrypto");
const { sendSms } = require("./smsCarrierService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");
const { isQuietHours, formatUtcSql, partsInZone, validZone } = require("../utils/dealerClock");

const TAKEOVER_TTL_MS = 48 * 60 * 60 * 1000;
const RESCUE_GRACE_MS = 24 * 60 * 60 * 1000; // keep row 24h after resume for rescue window

function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

function phoneTail(phone, len = 4) {
  const d = digitsOnly(phone);
  return d.slice(-Math.min(len, d.length));
}

function formatHumanUntilLabel(resumeAt, timezone = "America/New_York") {
  if (!resumeAt) return null;
  const date = resumeAt instanceof Date ? resumeAt : new Date(resumeAt);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const label = new Intl.DateTimeFormat("en-US", {
      timeZone: validZone(timezone),
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
    return `Human until ${label}`;
  } catch {
    return `Human until ${formatUtcSql(date)} UTC`;
  }
}

async function activateHumanTakeover({
  dealershipId,
  buyerPhone,
  leadId = null,
  reason = "manual_claim",
  vehicleName = "",
} = {}) {
  const phone = normalizePhone(buyerPhone) || String(buyerPhone || "").trim();
  if (!dealershipId || !phone) {
    return { activated: false, reason: "missing" };
  }

  const now = new Date();
  const resumeAt = new Date(now.getTime() + TAKEOVER_TTL_MS);

  // Clear any prior active row for this phone
  await pool.query(
    `UPDATE human_takeovers
     SET cleared_at = UTC_TIMESTAMP()
     WHERE dealership_id = ?
       AND buyer_phone = ?
       AND cleared_at IS NULL`,
    [dealershipId, phone]
  );

  const id = `ht_${randomUUID().slice(0, 12)}`;
  await pool.query(
    `INSERT INTO human_takeovers
      (id, dealership_id, buyer_phone, lead_id, reason, vehicle_name, paused_at, resume_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      dealershipId,
      phone,
      leadId || null,
      String(reason || "manual_claim").slice(0, 80),
      String(vehicleName || "").slice(0, 191) || null,
      formatUtcSql(now),
      formatUtcSql(resumeAt),
    ]
  );

  if (leadId) {
    await pool.query(`UPDATE leads SET human_takeover = 1 WHERE id = ?`, [leadId]);
  } else {
    await pool.query(
      `UPDATE leads SET human_takeover = 1
       WHERE dealership_id = ? AND customer_phone = ?`,
      [dealershipId, phone]
    );
  }

  return {
    activated: true,
    id,
    buyerPhone: phone,
    resumeAt,
    humanUntil: resumeAt.toISOString(),
    humanUntilLabel: formatHumanUntilLabel(resumeAt),
    reason,
  };
}

async function clearHumanTakeover({ dealershipId, buyerPhone, leadId = null } = {}) {
  const phone = normalizePhone(buyerPhone) || String(buyerPhone || "").trim();
  if (!dealershipId || !phone) return { cleared: false };

  await pool.query(
    `UPDATE human_takeovers
     SET cleared_at = UTC_TIMESTAMP()
     WHERE dealership_id = ?
       AND buyer_phone = ?
       AND cleared_at IS NULL`,
    [dealershipId, phone]
  );

  if (leadId) {
    await pool.query(`UPDATE leads SET human_takeover = 0 WHERE id = ?`, [leadId]);
  } else {
    await pool.query(
      `UPDATE leads SET human_takeover = 0
       WHERE dealership_id = ? AND customer_phone = ?`,
      [dealershipId, phone]
    );
  }
  return { cleared: true, buyerPhone: phone };
}

async function findActiveTakeover({ dealershipId, buyerPhone, leadId = null } = {}) {
  const phone = normalizePhone(buyerPhone) || String(buyerPhone || "").trim();
  if (!dealershipId) return null;

  const params = [dealershipId];
  let where = `dealership_id = ? AND cleared_at IS NULL AND resume_at > UTC_TIMESTAMP()`;
  if (phone) {
    where += ` AND buyer_phone = ?`;
    params.push(phone);
  } else if (leadId) {
    where += ` AND lead_id = ?`;
    params.push(leadId);
  } else {
    return null;
  }

  const [rows] = await pool.query(
    `SELECT * FROM human_takeovers
     WHERE ${where}
     ORDER BY paused_at DESC
     LIMIT 1`,
    params
  );
  return rows[0] || null;
}

async function getTakeoverSummaryForLead(lead, timezone = "America/New_York") {
  if (!lead) {
    return {
      humanTakeover: false,
      humanUntil: null,
      humanUntilLabel: null,
      collisionActive: false,
    };
  }
  const toggleOn = Boolean(lead.humanTakeover || lead.human_takeover);
  const active = await findActiveTakeover({
    dealershipId: lead.dealershipId || lead.dealership_id,
    buyerPhone: lead.customerPhone || lead.customer_phone,
    leadId: lead.id,
  });
  if (active) {
    const resumeAt = active.resume_at;
    return {
      humanTakeover: true,
      collisionActive: true,
      humanUntil: resumeAt,
      humanUntilLabel: formatHumanUntilLabel(resumeAt, timezone),
      takeoverReason: active.reason,
    };
  }
  if (toggleOn) {
    return {
      humanTakeover: true,
      collisionActive: false,
      humanUntil: null,
      humanUntilLabel: "Human takeover ON",
      takeoverReason: "toggle",
    };
  }
  return {
    humanTakeover: false,
    collisionActive: false,
    humanUntil: null,
    humanUntilLabel: null,
  };
}

/**
 * True if AI should stay quiet (toggle OR active 48h collision).
 */
async function shouldSkipAiReply({ dealershipId, leadId, buyerPhone } = {}) {
  if (leadId) {
    const [rows] = await pool.query(
      `SELECT human_takeover, customer_phone, dealership_id
       FROM leads WHERE id = ? LIMIT 1`,
      [leadId]
    );
    if (rows[0] && Number(rows[0].human_takeover)) {
      // Still honor timed takeover for humanUntil; toggle alone also skips
      const active = await findActiveTakeover({
        dealershipId: rows[0].dealership_id || dealershipId,
        buyerPhone: buyerPhone || rows[0].customer_phone,
        leadId,
      });
      return {
        skip: true,
        reason: active ? "COLLISION_TAKEOVER_ACTIVE" : "HUMAN_TAKEOVER_TOGGLE",
        active,
      };
    }
    const active = await findActiveTakeover({
      dealershipId: rows[0]?.dealership_id || dealershipId,
      buyerPhone: buyerPhone || rows[0]?.customer_phone,
      leadId,
    });
    if (active) {
      return { skip: true, reason: "COLLISION_TAKEOVER_ACTIVE", active };
    }
  } else if (dealershipId && buyerPhone) {
    const active = await findActiveTakeover({ dealershipId, buyerPhone });
    if (active) return { skip: true, reason: "COLLISION_TAKEOVER_ACTIVE", active };
  }
  return { skip: false };
}

async function findLeadsByPhoneTail(dealershipId, digits) {
  const tail = String(digits || "").replace(/\D/g, "");
  if (!dealershipId || tail.length < 4) return [];
  const [rows] = await pool.query(
    `SELECT id, customer_phone, customer_name, vehicle
     FROM leads
     WHERE dealership_id = ?
       AND customer_phone IS NOT NULL
       AND customer_phone <> ''
       AND RIGHT(REPLACE(REPLACE(REPLACE(customer_phone, '+', ''), '-', ''), ' ', ''), ?) = ?
     ORDER BY updated_at DESC
     LIMIT 10`,
    [dealershipId, tail.length, tail]
  );
  return rows || [];
}

/**
 * SMS hook: staff CLAIM/RESUME, or buyer under active takeover.
 */
async function handleSmsCollisionGuard({ account, fromPhone, body } = {}) {
  const dealershipId = account?.dealershipId;
  const from = normalizePhone(fromPhone) || String(fromPhone || "").trim();
  const trimmed = String(body || "").trim();
  if (!dealershipId || !from) return { intercepted: false };

  const staffPhones = parseAlertPhones(account.salesAlertPhones, account.managerMobile);
  const isStaff = staffPhones.includes(from);

  const claimMatch = trimmed.match(/^claim\s+(\d{4,10})$/i);
  if (isStaff && claimMatch) {
    const digits = claimMatch[1];
    const leads = await findLeadsByPhoneTail(dealershipId, digits);
    if (!leads.length) {
      return {
        intercepted: true,
        reply: `No active lead found ending in ${digits}.`,
        skipAi: true,
      };
    }
    for (const lead of leads) {
      await activateHumanTakeover({
        dealershipId,
        buyerPhone: lead.customer_phone,
        leadId: lead.id,
        reason: `staff_claim_${from}`,
        vehicleName: lead.vehicle || "",
      });
      // STEP 2: staff CLAIM → verified showroom visit (1 per phone+type per day)
      try {
        const {
          recordVerifiedShowroomVisit,
          VISIT_TYPES,
        } = require("./attributionTracker");
        await recordVerifiedShowroomVisit({
          dealershipId,
          customerPhone: lead.customer_phone,
          visitType: VISIT_TYPES.STAFF_CLAIM,
          vehicleDiscussed: lead.vehicle || null,
        });
      } catch (err) {
        console.error("[COLLISION] Claim visit log failed:", err.message);
      }
    }
    return {
      intercepted: true,
      reply: `AI paused for 48h on lead ending in ${digits}. Will auto-resume if unsold.`,
      skipAi: true,
      claimed: leads.length,
    };
  }

  const resumeMatch = trimmed.match(/^resume\s+(\d{4,10})$/i);
  if (isStaff && resumeMatch) {
    const digits = resumeMatch[1];
    const leads = await findLeadsByPhoneTail(dealershipId, digits);
    if (!leads.length) {
      // Also clear by phone tail on takeover table
      const [rows] = await pool.query(
        `SELECT buyer_phone, lead_id FROM human_takeovers
         WHERE dealership_id = ?
           AND cleared_at IS NULL
           AND RIGHT(REPLACE(REPLACE(REPLACE(buyer_phone, '+', ''), '-', ''), ' ', ''), ?) = ?`,
        [dealershipId, digits.length, digits]
      );
      for (const row of rows || []) {
        await clearHumanTakeover({
          dealershipId,
          buyerPhone: row.buyer_phone,
          leadId: row.lead_id,
        });
      }
      return {
        intercepted: true,
        reply: rows?.length
          ? `AI resumed immediately for lead ending in ${digits}.`
          : `No paused lead found ending in ${digits}.`,
        skipAi: true,
      };
    }
    for (const lead of leads) {
      await clearHumanTakeover({
        dealershipId,
        buyerPhone: lead.customer_phone,
        leadId: lead.id,
      });
    }
    return {
      intercepted: true,
      reply: `AI resumed immediately for lead ending in ${digits}.`,
      skipAi: true,
      resumed: leads.length,
    };
  }

  const gate = await shouldSkipAiReply({
    dealershipId,
    buyerPhone: from,
  });
  // lead_id checked by caller too; phone-level collision
  if (gate.skip && gate.reason === "COLLISION_TAKEOVER_ACTIVE") {
    return {
      intercepted: true,
      skipAi: true,
      reason: "HUMAN_TAKEOVER_ACTIVE",
      active: gate.active,
    };
  }

  return { intercepted: false };
}

/**
 * Email hook: rep from dealer email_domain CCs intake → pause AI on buyer.
 */
async function handleEmailCollisionGuard({
  dealershipId,
  emailDomain,
  senderEmail,
  buyerPhone,
  leadId = null,
  vehicleName = "",
} = {}) {
  if (!dealershipId || !emailDomain || !senderEmail || !buyerPhone) {
    return { intercepted: false };
  }
  const senderDomain = String(senderEmail.split("@")[1] || "")
    .trim()
    .toLowerCase();
  const dealerDomain = String(emailDomain || "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
  if (!senderDomain || !dealerDomain || senderDomain !== dealerDomain) {
    return { intercepted: false };
  }

  const activated = await activateHumanTakeover({
    dealershipId,
    buyerPhone,
    leadId,
    reason: `outbound_rep_email_${senderEmail}`,
    vehicleName,
  });
  return {
    intercepted: true,
    reason: "REP_OUTBOUND_EMAIL_DETECTED",
    ...activated,
  };
}

async function loadSmsAccount(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_profile_id, sms_status, sms_manager_mobile,
            senior_closer_mobile, sales_alert_phones
     FROM dealerships WHERE id = ? LIMIT 1`,
    [dealershipId]
  );
  const row = rows[0];
  if (!row?.sms_provider || !row.sms_phone_number || !row.sms_auth_token) return null;
  if (String(row.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED") return null;
  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch {
    return null;
  }
  return {
    dealershipId: row.id,
    dealershipName: row.name,
    timezone: row.timezone || "America/New_York",
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid,
    authToken,
    phoneNumber: row.sms_phone_number,
    carrierProfileId: row.sms_profile_id || null,
    managerMobile: row.sms_manager_mobile || "",
    seniorCloserMobile: row.senior_closer_mobile || "",
    salesAlertPhones: row.sales_alert_phones || "",
  };
}

/**
 * Hourly/5-min cron: after 48h pause expires, if unsold → soft check-in once.
 */
async function runTakeoverAutoRescueCron(now = new Date()) {
  const [rows] = await pool.query(
    `SELECT t.*, l.status AS lead_status, l.customer_name, l.opted_out, d.timezone
     FROM human_takeovers t
     LEFT JOIN leads l ON l.id = t.lead_id
     LEFT JOIN dealerships d ON d.id = t.dealership_id
     WHERE t.cleared_at IS NULL
       AND t.rescued_at IS NULL
       AND t.resume_at <= ?
       AND t.resume_at >= ?
     ORDER BY t.resume_at ASC
     LIMIT 100`,
    [
      formatUtcSql(now),
      formatUtcSql(new Date(now.getTime() - RESCUE_GRACE_MS)),
    ]
  );

  let sent = 0;
  for (const row of rows || []) {
    if (String(row.lead_status || "").toUpperCase() === "CLOSED") {
      await pool.query(
        `UPDATE human_takeovers SET rescued_at = UTC_TIMESTAMP(), cleared_at = UTC_TIMESTAMP() WHERE id = ?`,
        [row.id]
      );
      if (row.lead_id) {
        await pool.query(`UPDATE leads SET human_takeover = 0 WHERE id = ?`, [row.lead_id]);
      }
      continue;
    }
    if (Number(row.opted_out)) {
      await pool.query(
        `UPDATE human_takeovers SET rescued_at = UTC_TIMESTAMP(), cleared_at = UTC_TIMESTAMP() WHERE id = ?`,
        [row.id]
      );
      continue;
    }

    const account = await loadSmsAccount(row.dealership_id);
    if (!account) continue;
    if (isQuietHours(account.timezone || row.timezone || "America/New_York", now)) {
      continue;
    }

    const guard = await tcpaConsentGuard({
      dealershipId: row.dealership_id,
      leadId: row.lead_id,
      phone: row.buyer_phone,
      path: "collision_rescue_checkin",
    });
    if (!guard.allowed) continue;

    const firstName = String(row.customer_name || "there").trim().split(/\s+/)[0] || "there";
    const vehicle = row.vehicle_name || "the vehicle";
    const checkInText =
      `Hey ${firstName}, just checking in—did our team get all your questions answered on ${vehicle}? ` +
      `Let me know if you'd like to swing by for a quick look!`;

    try {
      await sendSms(account, { to: row.buyer_phone, body: checkInText });
      if (row.lead_id) {
        await Conversation.createMessage({
          leadId: row.lead_id,
          senderType: "AI",
          message: checkInText,
          channel: "sms",
        });
      }
      sent += 1;
    } catch (err) {
      console.error(`[COLLISION] Rescue SMS failed for ${row.id}:`, err.message);
      continue;
    }

    await pool.query(
      `UPDATE human_takeovers
       SET rescued_at = UTC_TIMESTAMP(), cleared_at = UTC_TIMESTAMP()
       WHERE id = ?`,
      [row.id]
    );
    if (row.lead_id) {
      await pool.query(`UPDATE leads SET human_takeover = 0 WHERE id = ?`, [row.lead_id]);
    }
  }

  if (sent) console.log(`[COLLISION] Auto-rescue check-ins sent: ${sent}`);
  return { sent, scanned: (rows || []).length };
}

async function getDealerEmailDomain(dealershipId) {
  const [rows] = await pool.query(
    `SELECT email_domain FROM dealerships WHERE id = ? LIMIT 1`,
    [dealershipId]
  );
  return String(rows[0]?.email_domain || "").trim().toLowerCase().replace(/^@/, "");
}

async function setDealerEmailDomain(dealershipId, domain) {
  const clean = String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/^https?:\/\//, "");
  await pool.query(`UPDATE dealerships SET email_domain = ? WHERE id = ?`, [
    clean || null,
    dealershipId,
  ]);
  return clean;
}

module.exports = {
  TAKEOVER_TTL_MS,
  activateHumanTakeover,
  clearHumanTakeover,
  findActiveTakeover,
  getTakeoverSummaryForLead,
  shouldSkipAiReply,
  handleSmsCollisionGuard,
  handleEmailCollisionGuard,
  runTakeoverAutoRescueCron,
  formatHumanUntilLabel,
  getDealerEmailDomain,
  setDealerEmailDomain,
  phoneTail,
  formatDisplayPhone,
};
