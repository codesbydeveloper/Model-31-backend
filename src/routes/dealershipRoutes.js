const express = require("express");
const dealershipController = require("../controllers/dealershipController");
const { authMiddleware, requireSuperAdmin } = require("../middleware/authMiddleware");

const router = express.Router();

// Register is public (no login). Dropdown needs id + name only via this list.
// All other dealership admin routes stay Super Admin + token.
router.get("/options", dealershipController.options);

router.use(authMiddleware, requireSuperAdmin);

router.get("/", dealershipController.list);
router.post("/", dealershipController.create);
router.get("/:id", dealershipController.getOne);
router.put("/:id", dealershipController.update);
router.patch("/:id/status", dealershipController.setStatus);
router.patch("/:id/archive", dealershipController.archive);
router.patch("/:id/unarchive", dealershipController.unarchive);
router.delete("/:id", dealershipController.archive);

module.exports = router;
