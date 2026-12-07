const billing = require("../services/superAdminBillingService");
const securityAlerts = require("../services/superAdminSecurityAlertsService");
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

module.exports = {
  listRooftops,
  getRooftop,
  listRooftopSoldCars,
  exportBillingCsv,
  viewRooftop,
  listSecurityAlerts,
};
