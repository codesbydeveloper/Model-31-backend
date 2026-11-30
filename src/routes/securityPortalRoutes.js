const express = require("express");
const ctrl = require("../controllers/securityPortalController");
const { csvUpload } = require("../middleware/csvUpload");
const { authMiddleware } = require("../middleware/authMiddleware");
const { error } = require("../utils/response");

const router = express.Router();

const READ_ROLES = [
  "Super Admin",
  "Dealership Admin",
  "Dealership Manager",
  "Inventory Manager",
  "Salesperson",
];

const APPROVE_ROLES = [
  "Super Admin",
  "Dealership Admin",
  "Dealership Manager",
  "Inventory Manager",
];

const AI_ROLES = ["Super Admin", "Dealership Admin"];

function requireSecurityRead(req, res, next) {
  if (!req.user || !READ_ROLES.includes(req.user.role)) {
    return error(res, "Security access required", 403);
  }
  if (req.user.role === "Super Admin") {
    req.dealershipId = req.query.dealershipId || req.body?.dealershipId || null;
    return next();
  }
  if (!req.user.dealershipId) {
    return error(res, "No dealership assigned to this account", 403);
  }
  req.dealershipId = req.user.dealershipId;
  next();
}

function requireManagerApprove(req, res, next) {
  if (!req.user || !APPROVE_ROLES.includes(req.user.role)) {
    return error(res, "Manager approval access required", 403);
  }
  if (req.user.role === "Super Admin") {
    req.dealershipId = req.query.dealershipId || req.body?.dealershipId || null;
    return next();
  }
  if (!req.user.dealershipId) {
    return error(res, "No dealership assigned to this account", 403);
  }
  req.dealershipId = req.user.dealershipId;
  next();
}

function requireAiAdmin(req, res, next) {
  if (!req.user || !AI_ROLES.includes(req.user.role)) {
    return error(res, "AI control access required", 403);
  }
  next();
}

router.use(authMiddleware);

router.get("/ai-control", requireAiAdmin, ctrl.getAiControl);
router.put("/ai-control", requireAiAdmin, ctrl.setAiControl);

router.get("/quarantine", requireSecurityRead, ctrl.listQuarantine);
router.post("/quarantine/:id/approve", requireManagerApprove, ctrl.approveQuarantine);
router.post("/quarantine/:id/reject", requireManagerApprove, ctrl.rejectQuarantine);

router.get("/batches", requireSecurityRead, ctrl.listBatches);
router.get("/locks", requireSecurityRead, ctrl.listLocks);
router.get("/audit", requireSecurityRead, ctrl.listAudit);

router.post("/authorize-action", requireSecurityRead, ctrl.authorizeAction);
router.post(
  "/inventory/secure-upload",
  requireManagerApprove,
  csvUpload,
  ctrl.uploadSecureInventory
);

module.exports = router;
