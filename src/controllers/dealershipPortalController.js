const dealershipPortalService = require("../services/dealershipPortalService");
const smsAccountService = require("../services/smsAccountService");
const bdcLeadManagerService = require("../services/bdcLeadManagerService");
const emailAiService = require("../services/emailAiService");
const AppError = require("../utils/AppError");
const { success, error } = require("../utils/response");

const DEALERSHIP_LEAD_STATUSES = ["NEW", "APPOINTMENT", "CLOSED"];

async function getLeadStatuses(req, res, next) {
  try {
    return success(res, {
      statuses: DEALERSHIP_LEAD_STATUSES.map((status) => ({
        value: status,
        label: status,
      })),
      values: DEALERSHIP_LEAD_STATUSES,
    });
  } catch (err) {
    next(err);
  }
}

async function dashboard(req, res, next) {
  try {
    const data = await dealershipPortalService.getDashboard(
      req.dealershipId,
      req.query
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listLeads(req, res, next) {
  try {
    const data = await dealershipPortalService.listLeads(req.dealershipId, req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getLead(req, res, next) {
  try {
    const lead = await dealershipPortalService.getLead(req.dealershipId, req.params.id);
    return success(res, { lead });
  } catch (err) {
    next(err);
  }
}

async function setLeadStatus(req, res, next) {
  try {
    const lead = await dealershipPortalService.setLeadStatus(
      req.dealershipId,
      req.params.id,
      req.body.status
    );
    return success(res, { message: "Lead status updated", lead });
  } catch (err) {
    next(err);
  }
}

async function assignLead(req, res, next) {
  try {
    const data = await dealershipPortalService.assignLead(
      req.dealershipId,
      req.params.id,
      req.body.salespersonId
    );
    return success(res, {
      message: data.message || "Salesperson assigned",
      ...data,
      lead: data.lead,
    });
  } catch (err) {
    next(err);
  }
}

async function reassignBillboardLead(req, res, next) {
  try {
    const salespersonId =
      req.body.salespersonId ?? req.body.salesperson_id ?? req.body.toSalespersonId ?? null;
    const data = await dealershipPortalService.reassignBillboardLead(
      req.dealershipId,
      req.params.id || req.params.leadId,
      salespersonId
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listConversations(req, res, next) {
  try {
    const data = await dealershipPortalService.listConversations(
      req.dealershipId,
      req.query
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getConversation(req, res, next) {
  try {
    const data = await dealershipPortalService.getConversation(
      req.dealershipId,
      req.params.leadId,
      req.query
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function sendMessage(req, res, next) {
  try {
    const message = await dealershipPortalService.sendMessage(
      req.dealershipId,
      req.params.leadId,
      req.body
    );
    return success(res, { message: "Message sent", data: message }, 201);
  } catch (err) {
    next(err);
  }
}

async function setHumanTakeover(req, res, next) {
  try {
    const data = await dealershipPortalService.setHumanTakeover(
      req.dealershipId,
      req.params.leadId || req.params.id,
      req.body || {}
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function setBuyerTier(req, res, next) {
  try {
    const data = await dealershipPortalService.setBuyerTier(
      req.dealershipId,
      req.params.leadId || req.params.id,
      req.body || {},
      req.user
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listSalespeople(req, res, next) {
  try {
    const data = await dealershipPortalService.listSalespeople(
      req.dealershipId,
      req.query
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listBillboardReps(req, res, next) {
  try {
    const data = await dealershipPortalService.listBillboardReps(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function setBillboardRepActive(req, res, next) {
  try {
    const raw = req.body?.isActive ?? req.body?.is_active ?? req.body?.active;
    if (raw === undefined) {
      throw new AppError("isActive is required (true or false)", 400);
    }
    const isActive =
      raw === true ||
      raw === 1 ||
      String(raw).toLowerCase() === "true" ||
      String(raw).toLowerCase() === "1" ||
      String(raw).toLowerCase() === "active";
    const isInactive =
      raw === false ||
      raw === 0 ||
      String(raw).toLowerCase() === "false" ||
      String(raw).toLowerCase() === "0" ||
      String(raw).toLowerCase() === "inactive";
    if (!isActive && !isInactive) {
      throw new AppError("isActive must be true or false", 400);
    }
    const data = await dealershipPortalService.setBillboardRepActive(
      req.dealershipId,
      req.params.salespersonId,
      Boolean(isActive)
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listSocialAccounts(req, res, next) {
  try {
    const data = await dealershipPortalService.listSocialAccounts(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function updateSocialAccount(req, res, next) {
  try {
    const account = await dealershipPortalService.updateSocialAccount(
      req.dealershipId,
      req.params.id,
      req.body
    );
    return success(res, { message: "Social account updated", account });
  } catch (err) {
    next(err);
  }
}

async function disconnectSocialAccount(req, res, next) {
  try {
    const account = await dealershipPortalService.disconnectSocialAccount(
      req.dealershipId,
      req.params.id
    );
    return success(res, { message: "Social account disconnected", account });
  } catch (err) {
    next(err);
  }
}

async function getCrm(req, res, next) {
  try {
    const data = await dealershipPortalService.getCrm(req.dealershipId, req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

function sendSampleCsv(res, file) {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
  return res.status(200).send(file.content);
}

function readOnlyFlags(req) {
  const canEdit =
    req.user?.role === "Dealership Admin" ||
    req.user?.role === "Dealership Manager" ||
    (req.user?.role === "Super Admin" && Boolean(req.viewRooftopId));
  return {
    canEdit,
    readOnly: !canEdit,
    canUpload: canEdit,
  };
}

async function getCrmHub(req, res, next) {
  try {
    const data = await bdcLeadManagerService.getCsvHub(req.dealershipId);
    return success(res, { ...data, ...readOnlyFlags(req) });
  } catch (err) {
    next(err);
  }
}

async function downloadSampleLeadsCsv(req, res, next) {
  try {
    return sendSampleCsv(res, bdcLeadManagerService.sampleLeadsCsv());
  } catch (err) {
    next(err);
  }
}

async function downloadSampleInventoryCsv(req, res, next) {
  try {
    return sendSampleCsv(res, bdcLeadManagerService.sampleInventoryCsv());
  } catch (err) {
    next(err);
  }
}

async function downloadSampleSoldCsv(req, res, next) {
  try {
    return sendSampleCsv(res, bdcLeadManagerService.sampleSoldCsv());
  } catch (err) {
    next(err);
  }
}

async function uploadCrmLeads(req, res, next) {
  try {
    const data = await bdcLeadManagerService.uploadLeads(req.dealershipId, req.file);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function uploadCrmInventory(req, res, next) {
  try {
    const data = await bdcLeadManagerService.uploadInventory(req.dealershipId, req.file);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function uploadCrmSold(req, res, next) {
  try {
    const data = await bdcLeadManagerService.uploadSold(req.dealershipId, req.file);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function listCrmSoldCharges(req, res, next) {
  try {
    const data = await bdcLeadManagerService.listCharges(req.dealershipId, req.query);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

/** Step 4: Verified Sold Cars list (this dealership only). */
async function listVerifiedSold(req, res, next) {
  try {
    const data = await bdcLeadManagerService.listVerifiedSold(
      req.dealershipId,
      req.query
    );
    return success(res, { ...data, ...readOnlyFlags(req) });
  } catch (err) {
    next(err);
  }
}

/** Step 4: Export Sold Log CSV (this dealership only). */
async function exportVerifiedSold(req, res, next) {
  try {
    const file = await bdcLeadManagerService.exportVerifiedSoldCsv(req.dealershipId);
    return sendSampleCsv(res, file);
  } catch (err) {
    next(err);
  }
}

async function markLeadSold(req, res, next) {
  try {
    const data = await bdcLeadManagerService.markSold(req.dealershipId, req.params.id);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function syncCrm(req, res, next) {
  try {
    const data = await dealershipPortalService.syncCrm(req.dealershipId);
    return success(res, { message: "CRM sync started", ...data });
  } catch (err) {
    next(err);
  }
}

async function listAiContent(req, res, next) {
  try {
    const data = await dealershipPortalService.listAiContent(
      req.dealershipId,
      req.query
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getAiContent(req, res, next) {
  try {
    const data = await dealershipPortalService.getAiContent(
      req.dealershipId,
      req.params.id
    );
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getReports(req, res, next) {
  try {
    const data = await dealershipPortalService.getReportsSummary(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getSettings(req, res, next) {
  try {
    const data = await dealershipPortalService.getSettings(req.dealershipId);
    return success(res, { ...data, ...readOnlyFlags(req) });
  } catch (err) {
    next(err);
  }
}

async function saveSettings(req, res, next) {
  try {
    const data = await dealershipPortalService.saveSettings(
      req.dealershipId,
      req.body
    );
    return success(res, { message: "Settings saved", ...data });
  } catch (err) {
    next(err);
  }
}

async function getSmsAccount(req, res, next) {
  try {
    const data = await smsAccountService.getSmsAccount(req.dealershipId);
    const flags = readOnlyFlags(req);
    if (!data) {
      return success(res, { connected: false, ...flags });
    }
    return success(res, { ...data, ...flags });
  } catch (err) {
    next(err);
  }
}

async function saveSmsAccount(req, res, next) {
  try {
    const data = await smsAccountService.saveSmsAccount(req.dealershipId, req.body || {});
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function connectSmsAccount(req, res, next) {
  try {
    const data = await smsAccountService.connectSmsAccount(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function disconnectSmsAccount(req, res, next) {
  try {
    const data = await smsAccountService.disconnectSmsAccount(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function getEmailAi(req, res, next) {
  try {
    const data = await emailAiService.getEmailAi(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

async function onboardEmailOnly(req, res, next) {
  try {
    const data = await emailAiService.onboardEmailOnly(req.dealershipId, req.body || {});
    return success(res, data, 201);
  } catch (err) {
    next(err);
  }
}

async function deleteSmsAccount(req, res, next) {
  try {
    const data = await smsAccountService.deleteSmsAccount(req.dealershipId);
    return success(res, data);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  dashboard,
  getLeadStatuses,
  listLeads,
  getLead,
  setLeadStatus,
  assignLead,
  reassignBillboardLead,
  listConversations,
  getConversation,
  setHumanTakeover,
  setBuyerTier,
  sendMessage,
  listSalespeople,
  listBillboardReps,
  setBillboardRepActive,
  listSocialAccounts,
  updateSocialAccount,
  disconnectSocialAccount,
  getCrm,
  getCrmHub,
  downloadSampleLeadsCsv,
  downloadSampleInventoryCsv,
  downloadSampleSoldCsv,
  uploadCrmLeads,
  uploadCrmInventory,
  uploadCrmSold,
  listCrmSoldCharges,
  listVerifiedSold,
  exportVerifiedSold,
  markLeadSold,
  syncCrm,
  listAiContent,
  getAiContent,
  getReports,
  getSettings,
  saveSettings,
  getSmsAccount,
  saveSmsAccount,
  connectSmsAccount,
  disconnectSmsAccount,
  deleteSmsAccount,
  getEmailAi,
  onboardEmailOnly,
};
