const express = require("express");
const ctrl = require("../controllers/socialBillboardController");
const { authMiddleware } = require("../middleware/authMiddleware");

const router = express.Router();

router.get("/billboard-kit", authMiddleware, ctrl.billboardKit);
router.get("/:dealerId/billboard-kit", authMiddleware, ctrl.billboardKit);

module.exports = router;
