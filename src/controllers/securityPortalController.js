const securityPortalService = require("../services/securityPortalService");
const { success } = require("../utils/response");

async function listQuarantine(req, res, next) {
  try {
    const data = await securityPortalService.listQuarantine(req.dealershipId, req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function approveQuarantine(req, res, next) {
  try {
    const data = await securityPortalService.approveQuarantine(
      req.dealershipId,
      req.params.id,
      req.user?.name || req.user?.email || "manager"
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function rejectQuarantine(req, res, next) {
  try {
    const data = await securityPortalService.rejectQuarantine(
      req.dealershipId,
      req.params.id,
      req.user?.name || req.user?.email || "manager",
      req.body?.note || req.body?.rejectionNote
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listBatches(req, res, next) {
  try {
    const data = await securityPortalService.listBatches(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listLocks(req, res, next) {
  try {
    const data = await securityPortalService.listLocks(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listAudit(req, res, next) {
  try {
    const data = await securityPortalService.listAudit(req.dealershipId, req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getAiControl(req, res, next) {
  try {
    const data = await securityPortalService.getAiControl();
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function setAiControl(req, res, next) {
  try {
    const paused =
      req.body?.paused !== undefined
        ? Boolean(req.body.paused)
        : req.body?.active !== undefined
          ? !Boolean(req.body.active)
          : true;
    const data = await securityPortalService.setAiPaused(
      paused,
      req.user?.name || req.user?.email || "admin"
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function authorizeAction(req, res, next) {
  try {
    const data = await securityPortalService.authorizeAiAction({
      dealershipId: req.dealershipId,
      action: req.body?.action,
      vin: req.body?.vin,
      leadId: req.body?.leadId,
      quotedPrice: req.body?.quotedPrice,
      idempotencyKey: req.body?.idempotencyKey,
      customerName: req.body?.customerName,
      actor: req.user?.name || "api",
    });
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function uploadSecureInventory(req, res, next) {
  try {
    const data = await securityPortalService.ingestInventoryFile(
      req.dealershipId,
      req.file,
      req.user?.name || "upload"
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listQuarantine,
  approveQuarantine,
  rejectQuarantine,
  listBatches,
  listLocks,
  listAudit,
  getAiControl,
  setAiControl,
  authorizeAction,
  uploadSecureInventory,
};
