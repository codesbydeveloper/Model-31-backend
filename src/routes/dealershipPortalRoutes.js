const express = require("express");
const ctrl = require("../controllers/dealershipPortalController");
const { csvUpload } = require("../middleware/csvUpload");
const {
  authMiddleware,
  requireDealershipPortal,
} = require("../middleware/authMiddleware");

const router = express.Router();

router.use(authMiddleware, requireDealershipPortal);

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

router.get("/salespeople", ctrl.listSalespeople);

router.get("/billboard-reps", ctrl.listBillboardReps);
router.patch("/billboard-reps/:salespersonId/active", ctrl.setBillboardRepActive);

router.get("/social-accounts", ctrl.listSocialAccounts);
router.put("/social-accounts/:id", ctrl.updateSocialAccount);
router.post("/social-accounts/:id/disconnect", ctrl.disconnectSocialAccount);

router.get("/crm", ctrl.getCrm);
router.get("/crm/hub", ctrl.getCrmHub);
router.get("/crm/leads/sample", ctrl.downloadSampleLeadsCsv);
router.get("/crm/inventory/sample", ctrl.downloadSampleInventoryCsv);
router.get("/crm/sold/sample", ctrl.downloadSampleSoldCsv);
router.post("/crm/leads/upload", csvUpload, ctrl.uploadCrmLeads);
router.post("/crm/inventory/upload", csvUpload, ctrl.uploadCrmInventory);
router.post("/crm/sold/upload", csvUpload, ctrl.uploadCrmSold);
router.get("/crm/sold", ctrl.listCrmSoldCharges);
router.post("/crm/leads/:id/mark-sold", ctrl.markLeadSold);
router.post("/crm/sync", ctrl.syncCrm);

router.get("/ai-content", ctrl.listAiContent);
router.get("/ai-content/:id", ctrl.getAiContent);

router.get("/reports/summary", ctrl.getReports);

router.get("/settings", ctrl.getSettings);
router.put("/settings", ctrl.saveSettings);

router.get("/email-ai", ctrl.getEmailAi);
router.post("/onboard-email-only", ctrl.onboardEmailOnly);

router.get("/sms-account", ctrl.getSmsAccount);
router.put("/sms-account", ctrl.saveSmsAccount);
router.post("/sms-account/connect", ctrl.connectSmsAccount);
router.post("/sms-account/disconnect", ctrl.disconnectSmsAccount);
router.delete("/sms-account", ctrl.deleteSmsAccount);

module.exports = router;
