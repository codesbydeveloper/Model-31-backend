/**
 * B6: Super Admin Screen 4 integrity APIs
 * - review flags (angry / toxic buyers)
 * - verify per-rooftop SHA-256 + PQC chain
 * - drift (>12%) + insider (>55% negative + >18% drop, 5+ notes)
 * - PQC / security status
 */

const pool = require("../config/database");
const AppError = require("../utils/AppError");
const { getPqcStatus } = require("../pqcSigner");
const {
  DriftMonitorService,
  InsiderDetectionService,
} = require("../m31IntegrityLayer");
const { verifyDealershipChain } = require("./m31IntegrityService");

function clampLimit(raw, fallback = 50) {
  return Math.min(100, Math.max(1, Number(raw) || fallback));
}

async function listReviewFlags(query = {}) {
  const limit = clampLimit(query.limit);
  const dealershipId = String(query.dealershipId || "").trim() || null;
  const status = String(query.status || "open").trim().toLowerCase();
  const openOnly = !(
    status === "all" ||
    status === "any" ||
    query.open === "0" ||
    query.open === false ||
    query.open === "false"
  );

  const params = [];
  let where = "1=1";
  if (dealershipId) {
    where += " AND f.dealership_id = ?";
    params.push(dealershipId);
  }
  if (openOnly && status !== "all") {
    where += " AND f.status = ?";
    params.push(status === "open" ? "open" : status);
  }

  const [rows] = await pool.query(
    `SELECT f.*, d.name AS dealership_name
     FROM screen4_review_flags f
     LEFT JOIN dealerships d ON d.id = f.dealership_id
     WHERE ${where}
     ORDER BY f.created_at DESC
     LIMIT ?`,
    [...params, limit]
  );

  const items = rows.map((row) => ({
    id: row.id,
    dealershipId: row.dealership_id,
    dealershipName: row.dealership_name || "",
    leadId: row.lead_id,
    channel: row.channel,
    messageText: row.message_text,
    toxicityScore:
      row.toxicity_score == null ? null : Number(row.toxicity_score),
    reasonCode: row.reason_code,
    authorId: row.author_id,
    scores:
      typeof row.scores_json === "string"
        ? JSON.parse(row.scores_json || "{}")
        : row.scores_json || {},
    status: row.status,
    createdAt: row.created_at,
    type: "SCREEN4_TOXICITY",
    typeLabel: "Angry buyer / toxicity review",
    title: "Screen 4 review flag",
    detail: row.message_text || row.reason_code || "Flagged for review",
  }));

  return {
    pageTitle: "Screen 4 Review Flags",
    description:
      "Non-blocking flags: frustrated buyers still got an AI reply; Super Admin reviews here.",
    items,
    total: items.length,
    listUrl: "/api/super-admin/billing/screen4/review-flags",
  };
}

async function resolveReviewFlag(flagId, { status = "reviewed", actor = null } = {}) {
  const id = Number(flagId);
  if (!Number.isFinite(id) || id <= 0) {
    throw new AppError("flag id is required", 400);
  }
  const next = String(status || "reviewed").slice(0, 32);
  const [result] = await pool.query(
    `UPDATE screen4_review_flags
     SET status = ?
     WHERE id = ?`,
    [next, id]
  );
  if (!result.affectedRows) {
    throw new AppError("Review flag not found", 404);
  }
  return {
    id,
    status: next,
    resolvedBy: actor || null,
    message: "Review flag updated",
  };
}

async function verifyRooftopChain(dealershipId) {
  const id = String(dealershipId || "").trim();
  if (!id) throw new AppError("dealershipId is required", 400);

  const [[dealer]] = await pool.query(
    `SELECT id, name FROM dealerships WHERE id = ? LIMIT 1`,
    [id]
  );
  if (!dealer) throw new AppError("Dealership not found", 404);

  const result = await verifyDealershipChain(id);
  const [[stats]] = await pool.query(
    `SELECT
       COUNT(*) AS total_rows,
       SUM(CASE WHEN entry_hash IS NOT NULL THEN 1 ELSE 0 END) AS chained_rows,
       SUM(CASE WHEN pqc_signature IS NOT NULL AND pqc_signature <> '' THEN 1 ELSE 0 END) AS signed_rows,
       MAX(created_at) AS last_entry_at
     FROM ai_action_audit_log
     WHERE dealership_id = ?`,
    [id]
  );

  return {
    dealershipId: id,
    dealershipName: dealer.name || "",
    valid: Boolean(result.valid),
    statusLabel: result.valid ? "valid" : "broken",
    verifiedCount: result.verifiedCount || 0,
    brokenAtId: result.brokenAtId || null,
    reason: result.reason || null,
    totals: {
      totalRows: Number(stats?.total_rows || 0),
      chainedRows: Number(stats?.chained_rows || 0),
      signedRows: Number(stats?.signed_rows || 0),
      lastEntryAt: stats?.last_entry_at || null,
    },
    pqc: getPqcStatus(),
    verifyUrl: `/api/super-admin/billing/screen4/verify-chain`,
  };
}

/**
 * Drift: last 30d vs prior 30d conversion (CLOSED / total leads) and avg lead score.
 * Threshold >12% relative move (client package).
 */
async function listDriftFlags(query = {}) {
  const dealershipId = String(query.dealershipId || "").trim() || null;
  const curParams = [];
  const prevParams = [];
  let curDealer = "";
  let prevDealer = "";
  let outerDealer = "";
  const outerParams = [];
  if (dealershipId) {
    curDealer = " AND dealership_id = ?";
    prevDealer = " AND dealership_id = ?";
    outerDealer = " AND d.id = ?";
    curParams.push(dealershipId);
    prevParams.push(dealershipId);
    outerParams.push(dealershipId);
  }

  const [rows] = await pool.query(
    `SELECT
       d.id AS dealership_id,
       d.name AS dealership_name,
       cur.total_leads AS current_leads,
       cur.closed_leads AS current_closed,
       cur.avg_score AS current_score_mean,
       prev.total_leads AS baseline_leads,
       prev.closed_leads AS baseline_closed,
       prev.avg_score AS baseline_score_mean
     FROM dealerships d
     LEFT JOIN (
       SELECT dealership_id,
              COUNT(*) AS total_leads,
              SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_leads,
              AVG(COALESCE(score, 0)) AS avg_score
       FROM leads
       WHERE created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
       ${curDealer}
       GROUP BY dealership_id
     ) cur ON cur.dealership_id = d.id
     LEFT JOIN (
       SELECT dealership_id,
              COUNT(*) AS total_leads,
              SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_leads,
              AVG(COALESCE(score, 0)) AS avg_score
       FROM leads
       WHERE created_at >= DATE_SUB(NOW(), INTERVAL 60 DAY)
         AND created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)
       ${prevDealer}
       GROUP BY dealership_id
     ) prev ON prev.dealership_id = d.id
     WHERE (cur.total_leads IS NOT NULL OR prev.total_leads IS NOT NULL)
       ${outerDealer}
     ORDER BY d.name ASC`,
    [...curParams, ...prevParams, ...outerParams]
  );

  const items = [];
  for (const row of rows) {
    const baselineConversion =
      Number(row.baseline_leads || 0) > 0
        ? Number(row.baseline_closed || 0) / Number(row.baseline_leads)
        : 0;
    const currentConversion =
      Number(row.current_leads || 0) > 0
        ? Number(row.current_closed || 0) / Number(row.current_leads)
        : 0;

    const monitor = new DriftMonitorService(
      {
        conversionRate: baselineConversion,
        leadScoreMean: Number(row.baseline_score_mean || 0),
        leadScoreStd: 0,
      },
      0.12
    );
    monitor.addWindowStats({
      windowStart: "prior_30d",
      windowEnd: "last_30d",
      conversionRate: currentConversion,
      leadScoreMean: Number(row.current_score_mean || 0),
      leadScoreStd: 0,
    });
    const report = monitor.getDriftReport();
    if (!report.driftDetected) continue;

    items.push({
      type: "DRIFT",
      typeLabel: "Behavioral drift",
      severity: "medium",
      dealershipId: row.dealership_id,
      dealershipName: row.dealership_name || "",
      title: "Conversion / score drift >12%",
      detail: `Conversion delta ${(report.conversionDelta * 100).toFixed(1)}%, score delta ${(report.scoreDelta * 100).toFixed(1)}%`,
      ...report,
      baselineLeads: Number(row.baseline_leads || 0),
      currentLeads: Number(row.current_leads || 0),
    });
  }

  return {
    pageTitle: "Drift Flags",
    thresholdPct: 12,
    items,
    total: items.length,
  };
}

/**
 * Insider: staff with 5+ notes, >55% negative keywords, and >18% conversion drop vs store.
 */
async function listInsiderFlags(query = {}) {
  const dealershipId = String(query.dealershipId || "").trim() || null;
  const detector = new InsiderDetectionService(0.55, 0.18, 5);

  const noteParams = [];
  let noteWhere = "1=1";
  if (dealershipId) {
    noteWhere += " AND l.dealership_id = ?";
    noteParams.push(dealershipId);
  }

  const [noteRows] = await pool.query(
    `SELECT n.user_id, n.note, n.lead_id, l.dealership_id, l.status,
            d.name AS dealership_name, u.name AS user_name
     FROM lead_notes n
     INNER JOIN leads l ON l.id = n.lead_id
     LEFT JOIN dealerships d ON d.id = l.dealership_id
     LEFT JOIN users u ON u.id = n.user_id
     WHERE ${noteWhere}
       AND n.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
     ORDER BY n.created_at DESC
     LIMIT 5000`,
    noteParams
  );

  const byUser = new Map();
  for (const row of noteRows) {
    const key = `${row.dealership_id}::${row.user_id}`;
    if (!byUser.has(key)) {
      byUser.set(key, {
        userId: row.user_id,
        userName: row.user_name || row.user_id,
        dealershipId: row.dealership_id,
        dealershipName: row.dealership_name || "",
        notes: [],
        conversions: [],
        leadSeen: new Set(),
      });
    }
    const bucket = byUser.get(key);
    bucket.notes.push(row.note || "");
    if (row.lead_id && !bucket.leadSeen.has(row.lead_id)) {
      bucket.leadSeen.add(row.lead_id);
      bucket.conversions.push(String(row.status || "").toUpperCase() === "CLOSED");
    }
  }

  // Global conversion per dealership (90d)
  const convParams = [];
  let convWhere = "created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)";
  if (dealershipId) {
    convWhere += " AND dealership_id = ?";
    convParams.push(dealershipId);
  }
  const [convRows] = await pool.query(
    `SELECT dealership_id,
            COUNT(*) AS total_leads,
            SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_leads
     FROM leads
     WHERE ${convWhere}
     GROUP BY dealership_id`,
    convParams
  );
  const globalByDealer = new Map();
  for (const row of convRows) {
    const total = Number(row.total_leads || 0);
    globalByDealer.set(
      row.dealership_id,
      total > 0 ? Number(row.closed_leads || 0) / total : 0
    );
  }

  const items = [];
  for (const bucket of byUser.values()) {
    detector.userStats.clear();
    detector.updateUserStats(bucket.userId, bucket.notes, bucket.conversions);
    const globalAvg = globalByDealer.get(bucket.dealershipId) || 0;
    const flagged = detector.flagSuspiciousUsers(globalAvg);
    for (const hit of flagged) {
      items.push({
        type: "INSIDER_POACHING",
        typeLabel: "Insider / anti-poaching",
        severity: "high",
        dealershipId: bucket.dealershipId,
        dealershipName: bucket.dealershipName,
        userId: bucket.userId,
        userName: bucket.userName,
        title: "Suspicious negative tagging + conversion drop",
        detail: `${bucket.userName}: ${(hit.negativeRatio * 100).toFixed(0)}% negative notes, ${hit.conversionDropPct}% conversion drop`,
        ...hit,
        storeConversion: Number(globalAvg.toFixed(4)),
      });
    }
  }

  return {
    pageTitle: "Insider Flags",
    thresholds: {
      negativeRatio: 0.55,
      conversionDrop: 0.18,
      minNotes: 5,
    },
    items,
    total: items.length,
  };
}

async function listDriftAndInsider(query = {}) {
  const [drift, insider] = await Promise.all([
    listDriftFlags(query),
    listInsiderFlags(query),
  ]);
  return {
    pageTitle: "Drift & Insider Flags",
    description:
      "Drift = >12% conversion/score move. Insider = >55% negative notes + >18% conversion drop (5+ notes).",
    driftItems: drift.items,
    insiderItems: insider.items,
    items: [...drift.items, ...insider.items],
    totals: {
      drift: drift.total,
      insider: insider.total,
      total: drift.total + insider.total,
    },
    listUrl: "/api/super-admin/billing/screen4/drift-insider",
  };
}

async function getSecurityStatus(query = {}) {
  const dealershipId = String(query.dealershipId || "").trim() || null;
  const pqc = getPqcStatus();

  const [[ledger]] = await pool.query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN pqc_signature IS NOT NULL AND pqc_signature <> '' THEN 1 ELSE 0 END) AS signed
     FROM model31_billing_ledger
     ${dealershipId ? "WHERE dealership_id = ?" : ""}`,
    dealershipId ? [dealershipId] : []
  );

  const [[audit]] = await pool.query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN entry_hash IS NOT NULL THEN 1 ELSE 0 END) AS chained,
       SUM(CASE WHEN pqc_signature IS NOT NULL AND pqc_signature <> '' THEN 1 ELSE 0 END) AS signed
     FROM ai_action_audit_log
     ${dealershipId ? "WHERE dealership_id = ?" : ""}`,
    dealershipId ? [dealershipId] : []
  );

  const [[flags]] = await pool.query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count
     FROM screen4_review_flags
     ${dealershipId ? "WHERE dealership_id = ?" : ""}`,
    dealershipId ? [dealershipId] : []
  );

  let chain = null;
  if (dealershipId) {
    try {
      chain = await verifyRooftopChain(dealershipId);
    } catch {
      chain = null;
    }
  }

  return {
    pageTitle: "Screen 4 Security Status",
    dealershipId: dealershipId || null,
    pqc: {
      ...pqc,
      // Never return private key material
      privateKeyLoaded: pqc.privateKeyLoaded,
      publicKeyLoaded: pqc.publicKeyLoaded,
      ready: Boolean(pqc.privateKeyLoaded && pqc.publicKeyLoaded),
    },
    ledger: {
      total: Number(ledger?.total || 0),
      signed: Number(ledger?.signed || 0),
    },
    auditLog: {
      total: Number(audit?.total || 0),
      chained: Number(audit?.chained || 0),
      signed: Number(audit?.signed || 0),
    },
    reviewFlags: {
      total: Number(flags?.total || 0),
      open: Number(flags?.open_count || 0),
    },
    chain: chain
      ? {
          valid: chain.valid,
          statusLabel: chain.statusLabel,
          verifiedCount: chain.verifiedCount,
          reason: chain.reason,
        }
      : null,
    appendOnly: {
      tables: ["model31_billing_ledger", "ai_action_audit_log"],
      codeGuard: true,
      note: "UPDATE/DELETE blocked in app code; MySQL triggers/REVOKE if applied on live",
    },
    urls: {
      reviewFlags: "/api/super-admin/billing/screen4/review-flags",
      verifyChain: "/api/super-admin/billing/screen4/verify-chain",
      driftInsider: "/api/super-admin/billing/screen4/drift-insider",
      securityStatus: "/api/super-admin/billing/screen4/security-status",
      pilotReport: "/api/super-admin/billing/screen4/pilot-report",
    },
  };
}

module.exports = {
  listReviewFlags,
  resolveReviewFlag,
  verifyRooftopChain,
  listDriftFlags,
  listInsiderFlags,
  listDriftAndInsider,
  getSecurityStatus,
};
