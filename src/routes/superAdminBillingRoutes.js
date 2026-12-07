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
// Step 5: click Cars Sold → VIN list for that rooftop
router.get("/rooftops/:dealershipId/sold-cars", ctrl.listRooftopSoldCars);
router.get("/rooftops/:dealershipId", ctrl.getRooftop);
router.post("/rooftops/:dealershipId/view", ctrl.viewRooftop);
router.get("/export", ctrl.exportBillingCsv);
router.get("/billing.csv", ctrl.exportBillingCsv);
// Step 15: PQC quarantine + insider manipulation alerts card
router.get("/security-alerts", ctrl.listSecurityAlerts);
router.get("/alerts", ctrl.listSecurityAlerts);

module.exports = router;
