const express = require("express");
const ctrl = require("../controllers/bioLinkController");

const router = express.Router();

// Public Instagram/TikTok bio handoff — no auth.
router.get("/:dealerId/:repCode", ctrl.bioHandoff);

module.exports = router;
