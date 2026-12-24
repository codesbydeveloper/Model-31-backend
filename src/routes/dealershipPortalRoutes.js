const express = require("express");
const ctrl = require("../controllers/dealershipPortalController");
const { csvUpload } = require("../middleware/csvUpload");
const {
  authMiddleware,
  requireDealershipPortal,
  requireDealershipRead,
} = require("../middleware/authMiddleware");

const router = express.Router();

router.use(authMiddleware);

// ---------------------------------------------------------------------------
// View-only for Salesperson + Admin/Manager (client: look OK, edit Admin-only)
// ---------------------------------------------------------------------------
router.get("/settings", requireDealershipRead, ctrl.getSettings);
router.get("/sms-account", requireDealershipRead, ctrl.getSmsAccount);
router.get("/voice-settings", requireDealershipRead, ctrl.getVoiceSettings);
router.get("/crm/hub", requireDealershipRead, ctrl.getCrmHub);
router.get("/crm/csv-hub", requireDealershipRead, ctrl.getCrmHub);
router.get("/crm/leads/sample", requireDealershipRead, ctrl.downloadSampleLeadsCsv);
router.get(
  "/crm/inventory/sample",
  requireDealershipRead,
  ctrl.downloadSampleInventoryCsv
);
router.get("/crm/sold/sample", requireDealershipRead, ctrl.downloadSampleSoldCsv);
router.get("/crm/sold", requireDealershipRead, ctrl.listCrmSoldCharges);
router.get("/crm/verified-sold/export", requireDealershipRead, ctrl.exportVerifiedSold);
// FE currently calls: GET /verified-sold/proof?vin=XXX
router.get(
  "/crm/verified-sold/proof",
  requireDealershipRead,
  ctrl.getVerifiedSoldProof
);
// Preferred: GET /verified-sold/:vin/proof
router.get(
  "/crm/verified-sold/:vin/proof",
  requireDealershipRead,
  ctrl.getVerifiedSoldProof
);
router.get("/crm/verified-sold", requireDealershipRead, ctrl.listVerifiedSold);

// Everything else stays Dealership Admin / Manager (writes + full portal)
router.use(requireDealershipPortal);

// STEP 6: dealer Approve / Dispute pending_review on Verified Sold
router.post(
  "/crm/verified-sold/:vin/approve",
  ctrl.approveVerifiedSoldPending
);
router.post(
  "/crm/verified-sold/:vin/dispute",
  ctrl.disputeVerifiedSoldPending
);

router.get("/dashboard", ctrl.dashboard);

router.get("/leads/statuses", ctrl.getLeadStatuses);
router.get("/leads", ctrl.listLeads);
router.post("/leads/upload", csvUpload, ctrl.uploadCrmLeads);
router.post("/leads/:id/mark-sold", ctrl.markLeadSold);
router.get("/leads/:id", ctrl.getLead);
router.patch("/leads/:id/status", ctrl.setLeadStatus);
router.patch("/leads/:id/assign", ctrl.assignLead);
router.patch("/leads/:id/reassign", ctrl.reassignBillboardLead);
router.post("/leads/:id/reassign", ctrl.reassignBillboardLead);

// Screen 2 inbox (+ alias)
router.get("/conversations", ctrl.listConversations);
router.get("/inbox", ctrl.listConversations);
router.get("/conversations/:leadId", ctrl.getConversation);
router.get("/inbox/:leadId", ctrl.getConversation);
router.post("/conversations/:leadId/messages", ctrl.sendMessage);
router.patch("/conversations/:leadId/human-takeover", ctrl.setHumanTakeover);
router.put("/conversations/:leadId/human-takeover", ctrl.setHumanTakeover);
router.patch("/leads/:id/human-takeover", ctrl.setHumanTakeover);
router.put("/leads/:id/human-takeover", ctrl.setHumanTakeover);
// Step 13: manager toggle REGULAR ↔ ADVOCATE
router.patch("/conversations/:leadId/buyer-tier", ctrl.setBuyerTier);
router.put("/conversations/:leadId/buyer-tier", ctrl.setBuyerTier);
router.patch("/leads/:id/buyer-tier", ctrl.setBuyerTier);
router.put("/leads/:id/buyer-tier", ctrl.setBuyerTier);
router.patch("/leads/:id/language", ctrl.setLeadLanguage);
router.patch("/conversations/:leadId/language", ctrl.setLeadLanguage);
router.patch("/inbox/:leadId/language", ctrl.setLeadLanguage);
router.patch("/inbox/:leadId/buyer-tier", ctrl.setBuyerTier);
router.put("/inbox/:leadId/buyer-tier", ctrl.setBuyerTier);

router.get("/salespeople", ctrl.listSalespeople);

router.get("/billboard-reps", ctrl.listBillboardReps);
router.patch("/billboard-reps/:salespersonId/active", ctrl.setBillboardRepActive);

router.get("/social-accounts", ctrl.listSocialAccounts);
router.put("/social-accounts/:id", ctrl.updateSocialAccount);
router.post("/social-accounts/:id/disconnect", ctrl.disconnectSocialAccount);

router.get("/crm", ctrl.getCrm);
router.post("/crm/leads/upload", csvUpload, ctrl.uploadCrmLeads);
router.post("/crm/inventory/upload", csvUpload, ctrl.uploadCrmInventory);
router.post("/crm/sold/upload", csvUpload, ctrl.uploadCrmSold);
router.post("/crm/leads/:id/mark-sold", ctrl.markLeadSold);
router.post("/crm/sync", ctrl.syncCrm);

router.get("/ai-content", ctrl.listAiContent);
router.get("/ai-content/:id", ctrl.getAiContent);

router.get("/reports/summary", ctrl.getReports);

router.put("/settings", ctrl.saveSettings);
router.put("/voice-settings", ctrl.saveVoiceSettings);

router.get("/email-ai", ctrl.getEmailAi);
router.put("/email-ai", ctrl.setEmailAiEnabled);
router.post("/onboard-email-only", ctrl.onboardEmailOnly);

router.put("/sms-account", ctrl.saveSmsAccount);
router.post("/sms-account/connect", ctrl.connectSmsAccount);
router.post("/sms-account/disconnect", ctrl.disconnectSmsAccount);
router.delete("/sms-account", ctrl.deleteSmsAccount);

// STEP 1: Brain core dry-run (no SMS send) — for Accord availability check
router.post("/brain/test-turn", ctrl.testBrainTurn);

module.exports = router;
