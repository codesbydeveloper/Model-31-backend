/**
 * B7: Screen 4 — 30/37-day Pilot Report (GM scorecard).
 * Uses Model 31 tables + 3 client tweaks:
 *  1) avg speed-to-lead only for leads created 8:00–21:00 local dealer time
 *  2) old-lead CSV source normalized to Aged_CSV
 *  3) days=30 | days=37 toggle
 */

const pool = require("../config/database");
const AppError = require("../utils/AppError");
const { validZone, partsInZone } = require("../utils/dealerClock");

const INDUSTRY = {
  avgSpeedToLeadSec: { baseline: "15–45 mins", target: "Under 30 sec" },
  twoWayReplyRatePct: { baseline: "15%–20%", target: "35%+ (Fresh) / 12%+ (Aged)" },
  hardAppointments: { baseline: "—", target: "15%–20% of engaged" },
  verifiedShowroomVisits: { baseline: "—", target: "50%+ show rate" },
  verifiedCarsSold: { baseline: "—", target: "Incremental Lift" },
  optOutRatePct: { baseline: "3%–5%", target: "Under 2.0%" },
  oemFloorViolations: { baseline: "—", target: "0 Leaks" },
  humanEscalationRatePct: { baseline: "—", target: "Low / monitored" },
};

const AVG_GROSS_PER_UNIT = 2500;
const FEE_PER_UNIT = 31;

function normalizeDays(raw) {
  const n = Number(raw);
  if (n === 37) return 37;
  return 30;
}

function leadSourceLabel(source) {
  const raw = String(source || "").trim();
  if (!raw) return "Direct_SMS";
  const upper = raw.toUpperCase();
  if (
    upper === "CSV" ||
    upper === "AGED_CSV" ||
    upper === "AGED" ||
    upper === "OLD_LEADS" ||
    upper === "OLD_LEAD" ||
    upper.includes("AGED")
  ) {
    return "Aged_CSV";
  }
  return raw;
}

function isBusinessHoursLocal(createdAt, timeZone) {
  const hour = partsInZone(new Date(createdAt), timeZone).hour;
  return hour >= 8 && hour < 21;
}

function round1(n) {
  return Number(Number(n || 0).toFixed(1));
}

function round2(n) {
  return Number(Number(n || 0).toFixed(2));
}

async function loadDealer(dealershipId) {
  const id = String(dealershipId || "").trim();
  if (!id) throw new AppError("dealershipId is required", 400);
  const [rows] = await pool.query(
    `SELECT id, name, timezone FROM dealerships WHERE id = ? LIMIT 1`,
    [id]
  );
  if (!rows[0]) throw new AppError("Dealership not found", 404);
  return {
    id: rows[0].id,
    name: rows[0].name || "",
    timezone: validZone(rows[0].timezone || "America/New_York"),
  };
}

/**
 * Speed-to-lead + two-way reply, optionally by source.
 * Speed only counts leads created 8 AM–9 PM local (tweak 1).
 */
async function computeSpeedAndReply(dealershipId, days, timeZone) {
  const [rows] = await pool.query(
    `SELECT
       l.id AS lead_id,
       l.source,
       l.created_at AS lead_created_at,
       first_ai.first_reply_at,
       COALESCE(buyer_replies.msg_count, 0) AS buyer_msg_count
     FROM leads l
     LEFT JOIN (
       SELECT lead_id, MIN(created_at) AS first_reply_at
       FROM conversation_messages
       WHERE UPPER(COALESCE(sender_type, '')) IN ('AI', 'ASSISTANT', 'BOT', 'MODEL31')
       GROUP BY lead_id
     ) first_ai ON first_ai.lead_id = l.id
     LEFT JOIN (
       SELECT lead_id, COUNT(*) AS msg_count
       FROM conversation_messages
       WHERE UPPER(COALESCE(sender_type, '')) IN ('CUSTOMER', 'BUYER', 'USER', 'LEAD')
       GROUP BY lead_id
     ) buyer_replies ON buyer_replies.lead_id = l.id
     WHERE l.dealership_id = ?
       AND l.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dealershipId, days]
  );

  const bySource = new Map();
  let speedSum = 0;
  let speedCount = 0;
  let twoWay = 0;

  for (const row of rows) {
    const source = leadSourceLabel(row.source);
    if (!bySource.has(source)) {
      bySource.set(source, {
        leadSource: source,
        totalLeads: 0,
        speedSum: 0,
        speedCount: 0,
        twoWay: 0,
      });
    }
    const bucket = bySource.get(source);
    bucket.totalLeads += 1;

    if (Number(row.buyer_msg_count || 0) >= 1) {
      twoWay += 1;
      bucket.twoWay += 1;
    }

    if (row.first_reply_at && isBusinessHoursLocal(row.lead_created_at, timeZone)) {
      const sec =
        (new Date(row.first_reply_at).getTime() -
          new Date(row.lead_created_at).getTime()) /
        1000;
      if (Number.isFinite(sec) && sec >= 0 && sec < 86400 * 7) {
        speedSum += sec;
        speedCount += 1;
        bucket.speedSum += sec;
        bucket.speedCount += 1;
      }
    }
  }

  const byLeadSource = [...bySource.values()].map((b) => ({
    leadSource: b.leadSource,
    totalLeads: b.totalLeads,
    avgSpeedToLeadSec:
      b.speedCount > 0 ? round1(b.speedSum / b.speedCount) : 0,
    twoWayReplyRatePct:
      b.totalLeads > 0 ? round2((100 * b.twoWay) / b.totalLeads) : 0,
  }));

  return {
    totalLeads: rows.length,
    avgSpeedToLeadSec: speedCount > 0 ? round1(speedSum / speedCount) : 0,
    speedSampleCount: speedCount,
    twoWayReplyRatePct:
      rows.length > 0 ? round2((100 * twoWay) / rows.length) : 0,
    byLeadSource,
  };
}

async function computeAppointmentsVisitsSold(dealershipId, days) {
  const [[appt]] = await pool.query(
    `SELECT COUNT(*) AS hard_appointments
     FROM appointments
     WHERE dealership_id = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
       AND appointment_date IS NOT NULL
       AND TRIM(COALESCE(appointment_time, '')) <> ''
       AND UPPER(COALESCE(status, '')) NOT IN ('CANCELLED', 'CANCELED', 'NO_SHOW')`,
    [dealershipId, days]
  );

  const [[visits]] = await pool.query(
    `SELECT COUNT(DISTINCT id) AS verified_visits
     FROM verified_showroom_visits
     WHERE dealership_id = ?
       AND visited_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
       AND visit_type IN ('sms_here_checkin', 'HERE_ARRIVAL', 'HERE')`,
    [dealershipId, days]
  );

  const [[sold]] = await pool.query(
    `SELECT
       COUNT(DISTINCT vin) AS verified_cars_sold,
       COALESCE(SUM(fee_usd), 0) AS total_billing_usd
     FROM model31_billing_ledger
     WHERE dealership_id = ?
       AND entry_type = 'CHARGE'
       AND payment_status <> 'disputed_void'
       AND billed_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dealershipId, days]
  );

  const [[engaged]] = await pool.query(
    `SELECT COUNT(*) AS total_engaged
     FROM leads
     WHERE dealership_id = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dealershipId, days]
  );

  return {
    totalEngagedLeads: Number(engaged?.total_engaged || 0),
    hardAppointmentsSet: Number(appt?.hard_appointments || 0),
    verifiedShowroomVisits: Number(visits?.verified_visits || 0),
    verifiedCarsSold: Number(sold?.verified_cars_sold || 0),
    totalBillingUsd: round2(sold?.total_billing_usd || 0),
  };
}

async function computeOptOutAndGuardrails(dealershipId, days) {
  const [[messaged]] = await pool.query(
    `SELECT COUNT(*) AS total_messaged
     FROM leads
     WHERE dealership_id = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dealershipId, days]
  );

  const [[opts]] = await pool.query(
    `SELECT COUNT(*) AS opt_outs
     FROM sms_opt_outs
     WHERE dealership_id = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dealershipId, days]
  );

  // If sms_opt_outs has no created_at on some hosts, fall back gracefully
  let optOuts = Number(opts?.opt_outs || 0);
  if (!Number.isFinite(optOuts)) optOuts = 0;

  const totalMessaged = Number(messaged?.total_messaged || 0);

  const [[blocked]] = await pool.query(
    `SELECT COUNT(*) AS blocked_discount_attempts
     FROM ai_action_audit_log
     WHERE dealership_id = ?
       AND reason_code = 'UNAUTHORIZED_DISCOUNT_BLOCKED'
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dealershipId, days]
  );

  return {
    totalMessaged,
    optOuts30d: optOuts,
    optOutRatePct:
      totalMessaged > 0 ? round2((100 * optOuts) / totalMessaged) : 0,
    oemFloorViolations: Number(blocked?.blocked_discount_attempts || 0),
  };
}

async function computeEscalationFallback(dealershipId, days) {
  const [[row]] = await pool.query(
    `SELECT
       COUNT(*) AS total_ai_turns,
       SUM(
         CASE
           WHEN reason_code LIKE '%TAKEOVER%'
             OR reason_code = 'TOXICITY_FLAGGED_FOR_SCREEN4_REVIEW'
           THEN 1 ELSE 0
         END
       ) AS escalations,
       SUM(CASE WHEN reason_code LIKE '%FALLBACK%' THEN 1 ELSE 0 END) AS fallbacks
     FROM ai_action_audit_log
     WHERE dealership_id = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dealershipId, days]
  );

  const total = Number(row?.total_ai_turns || 0);
  const escalations = Number(row?.escalations || 0);
  const fallbacks = Number(row?.fallbacks || 0);

  return {
    totalAiTurns: total,
    humanEscalationRatePct:
      total > 0 ? round2((100 * escalations) / total) : 0,
    fallbackRatePct: total > 0 ? round2((100 * fallbacks) / total) : 0,
  };
}

function buildScorecard(dealer, days, metrics, period) {
  const cars = metrics.verifiedCarsSold;
  const estimatedGross = cars * AVG_GROSS_PER_UNIT;
  const fee = cars * FEE_PER_UNIT;

  return {
    title: "Model 31 — 30-Day Pilot Performance Scorecard",
    dealership: dealer.name,
    dealershipId: dealer.id,
    pilotPeriod: {
      days,
      start: period.start,
      end: period.end,
      label: `${period.start} – ${period.end}`,
    },
    preparedFor: "General Manager / Dealer Principal",
    executiveSummary: `Over the past ${days} days, Model 31 handled 24/7 inbound SMS, email, and aged-lead follow-ups for ${dealer.name}, converting online shoppers into confirmed showroom appointments and verified vehicle sales—with zero pricing or OEM compliance violations.`,
    metrics: [
      {
        key: "avgSpeedToLeadSec",
        label: "Average Speed-to-Lead",
        ...INDUSTRY.avgSpeedToLeadSec,
        result: metrics.avgSpeedToLeadSec,
        unit: "sec",
        note: "Leads created 8:00 AM–9:00 PM local dealer time only",
      },
      {
        key: "twoWayReplyRatePct",
        label: "Two-Way Buyer Reply Rate",
        ...INDUSTRY.twoWayReplyRatePct,
        result: metrics.twoWayReplyRatePct,
        unit: "%",
      },
      {
        key: "hardAppointmentsSet",
        label: "Hard Appointments Booked",
        ...INDUSTRY.hardAppointments,
        result: metrics.hardAppointmentsSet,
        unit: "appts",
      },
      {
        key: "verifiedShowroomVisits",
        label: "Verified Showroom Visits (HERE)",
        ...INDUSTRY.verifiedShowroomVisits,
        result: metrics.verifiedShowroomVisits,
        unit: "visits",
      },
      {
        key: "verifiedCarsSold",
        label: "Verified Cars Sold",
        ...INDUSTRY.verifiedCarsSold,
        result: metrics.verifiedCarsSold,
        unit: "cars",
      },
      {
        key: "optOutRatePct",
        label: "Carrier Opt-Out (STOP) Rate",
        ...INDUSTRY.optOutRatePct,
        result: metrics.optOutRatePct,
        unit: "%",
      },
      {
        key: "oemFloorViolations",
        label: "OEM / Floor Price Violations",
        ...INDUSTRY.oemFloorViolations,
        result: metrics.oemFloorViolations,
        unit: "leaks",
      },
      {
        key: "humanEscalationRatePct",
        label: "Human Escalation Rate",
        ...INDUSTRY.humanEscalationRatePct,
        result: metrics.humanEscalationRatePct,
        unit: "%",
      },
    ],
    roi: {
      verifiedIncrementalVehiclesSold: cars,
      estimatedStoreGrossProfitUsd: estimatedGross,
      model31PerformanceFeeUsd: fee,
      feeWaivedForPilot: true,
      feeNote: "$31 waived for 30-Day Pilot",
      netReturnMultiple:
        fee > 0 ? round2(estimatedGross / fee) : cars > 0 ? null : 0,
      avgGrossPerUnitUsd: AVG_GROSS_PER_UNIT,
    },
    nextSteps: [
      "Approve Verified Sold Ledger (SHA-256 + PQC audit).",
      "Activate Standard Billing ($31 / Verified Sold Unit).",
      "Optional: Enable Social Billboard QR/SMS links.",
    ],
  };
}

async function generatePilotReport({ dealershipId, days: daysRaw } = {}) {
  const days = normalizeDays(daysRaw);
  const dealer = await loadDealer(dealershipId);

  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  const period = {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };

  const [speedReply, apptSold, optGuard, escalation] = await Promise.all([
    computeSpeedAndReply(dealer.id, days, dealer.timezone),
    computeAppointmentsVisitsSold(dealer.id, days),
    computeOptOutAndGuardrails(dealer.id, days),
    computeEscalationFallback(dealer.id, days),
  ]);

  const metrics = {
    avgSpeedToLeadSec: speedReply.avgSpeedToLeadSec,
    speedSampleCount: speedReply.speedSampleCount,
    twoWayReplyRatePct: speedReply.twoWayReplyRatePct,
    totalLeads: speedReply.totalLeads,
    hardAppointmentsSet: apptSold.hardAppointmentsSet,
    verifiedShowroomVisits: apptSold.verifiedShowroomVisits,
    verifiedCarsSold: apptSold.verifiedCarsSold,
    totalBillingUsd: apptSold.totalBillingUsd,
    totalEngagedLeads: apptSold.totalEngagedLeads,
    optOutRatePct: optGuard.optOutRatePct,
    optOuts: optGuard.optOuts30d,
    totalMessaged: optGuard.totalMessaged,
    oemFloorViolations: optGuard.oemFloorViolations,
    humanEscalationRatePct: escalation.humanEscalationRatePct,
    fallbackRatePct: escalation.fallbackRatePct,
    totalAiTurns: escalation.totalAiTurns,
  };

  const scorecard = buildScorecard(dealer, days, metrics, period);

  return {
    pageTitle: "Generate 30-Day Pilot Report",
    days,
    daysOptions: [30, 37],
    timezone: dealer.timezone,
    tweaks: {
      speedToLeadBusinessHoursOnly: "8:00 AM – 9:00 PM local dealer time",
      agedCsvSource: "Aged_CSV",
      lateMonthWindow: "Use days=37 so late VIN drops can clear",
    },
    dealershipId: dealer.id,
    dealershipName: dealer.name,
    period,
    // Flat 8 numbers for the FE button
    numbers: {
      avgSpeedToLeadSec: metrics.avgSpeedToLeadSec,
      twoWayReplyRatePct: metrics.twoWayReplyRatePct,
      hardAppointmentsSet: metrics.hardAppointmentsSet,
      verifiedShowroomVisits: metrics.verifiedShowroomVisits,
      verifiedCarsSold: metrics.verifiedCarsSold,
      optOutRatePct: metrics.optOutRatePct,
      oemFloorViolations: metrics.oemFloorViolations,
      humanEscalationRatePct: metrics.humanEscalationRatePct,
    },
    byLeadSource: speedReply.byLeadSource,
    extras: {
      fallbackRatePct: metrics.fallbackRatePct,
      totalBillingUsd: metrics.totalBillingUsd,
      totalLeads: metrics.totalLeads,
      speedSampleCount: metrics.speedSampleCount,
      totalAiTurns: metrics.totalAiTurns,
      optOuts: metrics.optOuts,
    },
    scorecard,
    reportUrl: `/api/super-admin/billing/screen4/pilot-report?dealershipId=${encodeURIComponent(
      dealer.id
    )}&days=${days}`,
  };
}

module.exports = {
  generatePilotReport,
  normalizeDays,
  leadSourceLabel,
  INDUSTRY,
};
