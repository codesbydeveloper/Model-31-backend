const express = require("express");
const ctrl = require("../controllers/socialBillboardController");
const { authMiddleware } = require("../middleware/authMiddleware");

const router = express.Router();

router.get("/billboard-kit", authMiddleware, ctrl.billboardKit);
router.get("/billboard-links", authMiddleware, ctrl.billboardLinks);
router.get("/:dealerId/billboard-kit", authMiddleware, ctrl.billboardKit);
router.get("/:dealerId/billboard-links", authMiddleware, ctrl.billboardLinks);
// Public share image — openable in browser for Instagram/TikTok handoff.
router.get("/:dealerId/stamped-post/:stock", ctrl.stampedPost);

module.exports = router;
