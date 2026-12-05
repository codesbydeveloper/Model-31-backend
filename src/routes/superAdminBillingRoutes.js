const express = require("express");
const ctrl = require("../controllers/superAdminBillingController");
const {
  authMiddleware,
  requireSuperAdmin,
} = require("../middleware/authMiddleware");

const router = express.Router();

router.use(authMiddleware, requireSuperAdmin);

// Screen 4: rooftops + $31 billing + webhook health
router.get("/rooftops", ctrl.listRooftops);
router.get("/rooftops/:dealershipId", ctrl.getRooftop);
router.post("/rooftops/:dealershipId/view", ctrl.viewRooftop);
router.get("/export", ctrl.exportBillingCsv);
router.get("/billing.csv", ctrl.exportBillingCsv);

module.exports = router;
