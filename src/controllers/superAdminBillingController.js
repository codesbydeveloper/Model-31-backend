const billing = require("../services/superAdminBillingService");
const securityAlerts = require("../services/superAdminSecurityAlertsService");
const screen4 = require("../services/superAdminScreen4IntegrityService");
const pilotReport = require("../services/superAdminPilotReportService");
const { success } = require("../utils/response");

async function listRooftops(req, res, next) {
  try {
    const data = await billing.listRooftops(req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getRooftop(req, res, next) {
  try {
    const data = await billing.getRooftop(req.params.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listRooftopSoldCars(req, res, next) {
  try {
    const data = await billing.listRooftopSoldCars(
      req.params.dealershipId,
      req.query
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function exportBillingCsv(req, res, next) {
  try {
    const file = await billing.exportBillingCsv(req.query);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
    return res.status(200).send(file.content);
  } catch (err) {
    next(err);
  }
}

async function viewRooftop(req, res, next) {
  try {
    const data = await billing.viewRooftop(req.user, req.params.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listSecurityAlerts(req, res, next) {
  try {
    const data = await securityAlerts.listSecurityAlerts(req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

/** STEP E / STEP 6: Pending review — Approve / Void + Disputed label */
async function listPendingReview(req, res, next) {
  try {
    const { listPendingReview: listPending } = require("../services/vanishedVinBillingEngine");
    const dealershipId = String(req.query.dealershipId || "").trim() || null;
    const data = await listPending(dealershipId, req.query);
    const disputedCount = (data.items || []).filter((r) => r.disputed).length;
    return success(res, {
      pageTitle: "Pending review",
      description:
        "Pending matches — approve to bill $31, or void. Dealer disputes show as Disputed.",
      disputedCount,
      ...data,
    });
  } catch (err) {
    next(err);
  }
}

async function approvePendingReview(req, res, next) {
  try {
    const { approvePendingVanished } = require("../services/vanishedVinBillingEngine");
    const dealershipId = String(req.body.dealershipId || req.params.dealershipId || "").trim();
    const vin = String(req.body.vin || req.params.vin || "").trim();
    const data = await approvePendingVanished({ dealershipId, vin });
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function voidPendingOrCharge(req, res, next) {
  try {
    const { voidLedgerCharge } = require("../services/vanishedVinBillingEngine");
    const { QUEUE_STATUS } = require("../services/vanishedInventoryService");
    const pool = require("../config/database");
    const dealershipId = String(req.body.dealershipId || req.params.dealershipId || "").trim();
    const vin = String(req.body.vin || req.params.vin || "").trim();
    const reason = String(req.body.reason || "super_admin_void").trim();

    // Clear pending review without billing
    await pool.query(
      `UPDATE vanished_inventory_queue
       SET status = ?
       WHERE dealership_id = ? AND vin = ? AND status = ?`,
      [QUEUE_STATUS.REMOVED_UNBILLED, dealershipId, vin, QUEUE_STATUS.PENDING_REVIEW]
    );

    const data = await voidLedgerCharge({
      dealershipId,
      vin,
      reason,
      actor: req.user?.email || req.user?.id || "super_admin",
    });
    return success(res, { ...data, queueCleared: true });
  } catch (err) {
    next(err);
  }
}

async function getSoldProof(req, res, next) {
  try {
    const { getAttributionProof } = require("../services/vanishedVinBillingEngine");
    const dealershipId = String(req.params.dealershipId || req.query.dealershipId || "").trim();
    const proof = await getAttributionProof(dealershipId, req.params.vin);
    if (!proof) {
      return res.status(404).json({ success: false, message: "Proof not found" });
    }
    return success(res, {
      ...proof,
      fingerprint: proof.fingerprint || proof.sha256Fingerprint || null,
      attributionTier:
        proof.attributionTier ||
        proof.proof?.attribution_tier ||
        proof.tier ||
        null,
      attributionTierLabel:
        proof.attributionTierLabel ||
        proof.proof?.attribution_tier_label ||
        proof.tierLabel ||
        null,
      vanishedAt: proof.proof?.vanished_from_inventory_at || proof.vanishedAt || null,
      firstAiTouchAt: proof.proof?.first_ai_touch_at || null,
      lastAiTouchAt: proof.proof?.last_ai_touch_at || null,
    });
  } catch (err) {
    next(err);
  }
}

/** B6: Screen 4 integrity APIs */
async function listScreen4ReviewFlags(req, res, next) {
  try {
    const data = await screen4.listReviewFlags(req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function resolveScreen4ReviewFlag(req, res, next) {
  try {
    const data = await screen4.resolveReviewFlag(req.params.flagId, {
      status: req.body?.status || "reviewed",
      actor: req.user?.email || req.user?.id || "super_admin",
    });
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function verifyScreen4Chain(req, res, next) {
  try {
    const dealershipId =
      req.body?.dealershipId ||
      req.query.dealershipId ||
      req.params.dealershipId;
    const data = await screen4.verifyRooftopChain(dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listScreen4DriftInsider(req, res, next) {
  try {
    const data = await screen4.listDriftAndInsider(req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getScreen4SecurityStatus(req, res, next) {
  try {
    const data = await screen4.getSecurityStatus(req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

/** B7: 30/37-day pilot report (8 GM numbers + scorecard) */
async function getScreen4PilotReport(req, res, next) {
  try {
    const dealershipId =
      req.query.dealershipId ||
      req.body?.dealershipId ||
      req.params.dealershipId;
    const days = req.query.days || req.body?.days || 30;
    const data = await pilotReport.generatePilotReport({ dealershipId, days });
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listRooftops,
  getRooftop,
  listRooftopSoldCars,
  exportBillingCsv,
  viewRooftop,
  listSecurityAlerts,
  listPendingReview,
  approvePendingReview,
  voidPendingOrCharge,
  getSoldProof,
  listScreen4ReviewFlags,
  resolveScreen4ReviewFlag,
  verifyScreen4Chain,
  listScreen4DriftInsider,
  getScreen4SecurityStatus,
  getScreen4PilotReport,
};
