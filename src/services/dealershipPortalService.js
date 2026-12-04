const Lead = require("../models/Lead");
const User = require("../models/User");
const Conversation = require("../models/Conversation");
const SocialAccount = require("../models/SocialAccount");
const DealershipCrm = require("../models/DealershipCrm");
const bdcLeadManagerService = require("./bdcLeadManagerService");
const AiContent = require("../models/AiContent");
const DealershipSettings = require("../models/DealershipSettings");
const Dealership = require("../models/Dealership");
const pool = require("../config/database");
const AppError = require("../utils/AppError");
const { assertStatusChangeAllowed } = require("./salespersonGuardService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");

async function getDealershipContext(dealershipId) {
  const dealership = await Dealership.findById(dealershipId);
  if (!dealership) throw new AppError("Dealership not found", 404);
  return dealership;
}

async function assertLeadInDealership(leadId, dealershipId) {
  const lead = await Lead.findById(leadId);
  if (!lead || lead.dealershipId !== dealershipId) {
    throw new AppError("Lead not found", 404);
  }
  return lead;
}

const QUALIFIED_STATUSES = [
  "QUALIFIED",
  "CONTACTED",
  "APPOINTMENT",
  "ROUTED",
  "CLOSED",
];
const DEALERSHIP_LEAD_STATUSES = ["NEW", "APPOINTMENT", "CLOSED"];
const SOURCE_BUCKETS = ["Website", "Facebook", "Instagram", "WhatsApp", "Other"];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function toDateKey(value) {
  if (!value) return null;
  if (typeof value === "string") {
    const m = value.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function chartLabel(dateKey) {
  const d = new Date(`${dateKey}T00:00:00`);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function sourceBucket(source) {
  const value = String(source || "").trim().toLowerCase();
  if (!value) return "Other";
  if (value.includes("facebook")) return "Facebook";
  if (value.includes("instagram")) return "Instagram";
  if (value.includes("whatsapp")) return "WhatsApp";
  if (value.includes("web") || value.includes("site")) return "Website";
  return "Other";
}

async function getDashboard(dealershipId, query = {}) {
  const dealership = await getDealershipContext(dealershipId);
  const trendDays = Math.min(30, Math.max(7, Number(query.days) || 9));

  const [cardRows] = await pool.query(
    `SELECT
      SUM(CASE WHEN DATE(created_at) = CURDATE() THEN 1 ELSE 0 END) AS leads_today,
      SUM(CASE WHEN status IN (${QUALIFIED_STATUSES.map(() => "?").join(", ")}) THEN 1 ELSE 0 END) AS qualified_leads,
      SUM(CASE WHEN salesperson_id IS NOT NULL THEN 1 ELSE 0 END) AS assigned_leads
     FROM leads
     WHERE dealership_id = ?`,
    [...QUALIFIED_STATUSES, dealershipId]
  );
  const cards = cardRows[0] || {};

  const [appointmentRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM appointments WHERE dealership_id = ?`,
    [dealershipId]
  );

  const [soldRows] = await pool.query(
    `SELECT
      COUNT(*) AS sold_deals,
      COALESCE(SUM(deal_amount), 0) AS revenue
     FROM sold_deals
     WHERE dealership_id = ?`,
    [dealershipId]
  );

  const [onLotRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM leads WHERE dealership_id = ? AND on_lot = 1`,
    [dealershipId]
  );

  const leadsToday = Number(cards.leads_today) || 0;
  const qualifiedLeads = Number(cards.qualified_leads) || 0;
  const assignedLeads = Number(cards.assigned_leads) || 0;
  const appointments = Number(appointmentRows[0]?.total) || 0;
  const soldDeals = Number(soldRows[0]?.sold_deals) || 0;
  const revenue = Number(soldRows[0]?.revenue) || 0;
  const customersOnLot = Number(onLotRows[0]?.total) || 0;

  const [trendRows] = await pool.query(
    `SELECT
      DATE(created_at) AS day,
      COUNT(*) AS leads,
      SUM(CASE WHEN status IN (${QUALIFIED_STATUSES.map(() => "?").join(", ")}) THEN 1 ELSE 0 END) AS qualified
     FROM leads
     WHERE dealership_id = ?
       AND created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
     GROUP BY DATE(created_at)
     ORDER BY day ASC`,
    [...QUALIFIED_STATUSES, dealershipId, trendDays - 1]
  );

  const trendMap = new Map();
  for (const row of trendRows) {
    const key = toDateKey(row.day);
    if (!key) continue;
    trendMap.set(key, {
      leads: Number(row.leads) || 0,
      qualified: Number(row.qualified) || 0,
    });
  }

  const leadTrend = [];
  for (let i = trendDays - 1; i >= 0; i -= 1) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const key = toDateKey(d);
    const point = trendMap.get(key) || { leads: 0, qualified: 0 };
    leadTrend.push({
      date: key,
      label: chartLabel(key),
      leads: point.leads,
      qualified: point.qualified,
    });
  }

  const [sourceRows] = await pool.query(
    `SELECT source, COUNT(*) AS total
     FROM leads
     WHERE dealership_id = ?
     GROUP BY source`,
    [dealershipId]
  );

  const sourceTotals = {
    Website: 0,
    Facebook: 0,
    Instagram: 0,
    WhatsApp: 0,
    Other: 0,
  };
  for (const row of sourceRows) {
    const bucket = sourceBucket(row.source);
    sourceTotals[bucket] += Number(row.total) || 0;
  }
  const leadSources = SOURCE_BUCKETS.map((name) => ({
    source: name,
    value: sourceTotals[name],
  }));

  return {
    dealership: {
      id: dealership.id,
      name: dealership.name,
    },
    stats: {
      leadsToday,
      qualifiedLeads,
      assignedLeads,
      appointments,
      soldDeals,
      revenue,
      customersOnLot,
    },
    leadTrend,
    leadSources,
    salesFunnel: [
      { stage: "Leads", value: leadsToday },
      { stage: "Qualified", value: qualifiedLeads },
      { stage: "Assigned", value: assignedLeads },
      { stage: "Appointment", value: appointments },
      { stage: "Sold", value: soldDeals },
    ],
  };
}

async function listLeads(dealershipId, query) {
  await getDealershipContext(dealershipId);
  const [result, stats] = await Promise.all([
    Lead.list({
      dealershipId,
      search: query.search || "",
      page: query.page,
      limit: query.limit,
    }),
    Lead.getStats(dealershipId),
  ]);
  return {
    ...result,
    leads: (result.leads || []).map((lead) => ({
      ...lead,
      vehicleInterest: lead.vehicle || "",
      tradeIn: lead.tradeIn || "",
      canMarkSold: String(lead.status || "").toUpperCase() !== "CLOSED",
    })),
    stats,
  };
}

async function getLead(dealershipId, leadId) {
  return assertLeadInDealership(leadId, dealershipId);
}

async function setLeadStatus(dealershipId, leadId, status) {
  await assertLeadInDealership(leadId, dealershipId);
  await assertStatusChangeAllowed(leadId, status);
  if (!DEALERSHIP_LEAD_STATUSES.includes(status)) {
    throw new AppError(
      `status must be one of: ${DEALERSHIP_LEAD_STATUSES.join(", ")}`,
      400
    );
  }
  return Lead.updateStatus(leadId, status);
}

async function assignLead(dealershipId, leadId, salespersonId) {
  await assertLeadInDealership(leadId, dealershipId);
  if (salespersonId) {
    const user = await User.findById(salespersonId);
    if (!user || user.dealershipId !== dealershipId || user.role !== "Salesperson") {
      throw new AppError("Salesperson not found in this dealership", 404);
    }
  }
  return Lead.assignSalesperson(leadId, salespersonId || null);
}

async function listConversations(dealershipId, query = {}) {
  await getDealershipContext(dealershipId);
  const search = String(query.search || "").trim();
  const conversations = await Conversation.listConversationLeads(dealershipId, search);
  return { conversations, search };
}

async function getConversation(dealershipId, leadId, query = {}) {
  const lead = await assertLeadInDealership(leadId, dealershipId);
  const search = String(query.search || "").trim();
  const { listFacebookMessagesForLead, messagesForConversation } = require("./facebookReplyService");
  const [localMessages, facebookMessages] = await Promise.all([
    Conversation.listByLead(leadId, search),
    listFacebookMessagesForLead(leadId),
  ]);
  let messages = messagesForConversation(localMessages, facebookMessages);
  if (search) {
    const needle = search.toLowerCase();
    messages = messages.filter((item) =>
      String(item.message || "").toLowerCase().includes(needle)
    );
  }
  return {
    lead,
    messages,
    search,
  };
}

async function sendMessage(dealershipId, leadId, body) {
  const lead = await assertLeadInDealership(leadId, dealershipId);
  if (!body.message || String(body.message).trim() === "") {
    throw new AppError("message is required", 400);
  }
  const senderType = body.senderType || "AI";
  if (!["CUSTOMER", "AI", "STAFF"].includes(senderType)) {
    throw new AppError("senderType must be CUSTOMER, AI, or STAFF", 400);
  }
  const text = String(body.message).trim();
  const { sendFacebookReplyToLead } = require("./facebookReplyService");
  const facebook = await sendFacebookReplyToLead(leadId, text);
  if (facebook.sent) return facebook.message;
  if (senderType !== "CUSTOMER") {
    const guard = await tcpaConsentGuard({
      dealershipId: lead.dealershipId,
      leadId: lead.id,
      phone: lead.customerPhone,
      path: "dealership_portal_manual_send",
    });
    if (!guard.allowed) {
      throw new AppError(
        `Texting ${guard.action === "HOLD" ? "held" : "blocked"}: ${guard.reason}${
          guard.sendAfterSql ? ` until ${guard.sendAfterSql} UTC` : ""
        }`,
        403
      );
    }
  }
  const message = await Conversation.createMessage({
    leadId,
    senderType,
    message: text,
  });
  return message;
}

async function listSalespeople(dealershipId, query) {
  await getDealershipContext(dealershipId);
  const result = await User.listSalespeopleByDealership(dealershipId, {
    page: query.page,
    limit: query.limit,
  });

  const salespeople = [];
  for (const user of result.users) {
    const [assignedRows] = await pool.query(
      `SELECT COUNT(*) AS total FROM leads WHERE dealership_id = ? AND salesperson_id = ?`,
      [dealershipId, user.id]
    );
    const [soldRows] = await pool.query(
      `SELECT COUNT(*) AS total FROM leads
       WHERE dealership_id = ? AND salesperson_id = ? AND status = 'CLOSED'`,
      [dealershipId, user.id]
    );
    salespeople.push({
      id: user.id,
      name: user.name,
      email: user.email,
      presence: user.presence || "OFFLINE",
      assigned: Number(assignedRows[0]?.total) || 0,
      sold: Number(soldRows[0]?.total) || 0,
      status: user.status,
    });
  }

  return { salespeople, pagination: result.pagination };
}

function smsAccountCard(sms) {
  if (!sms?.phoneNumber && !sms?.providerType) return null;
  const connected = sms.status === "CONNECTED" || sms.connected === true;
  return {
    id: "sms_account",
    platform: "SMS",
    accountName: sms.phoneNumber,
    status: connected ? "CONNECTED" : "DISCONNECTED",
    providerType: sms.providerType,
    phoneNumber: sms.phoneNumber,
    managerMobile: sms.managerMobile || "",
    managerEmail: sms.managerEmail || "",
    lastUpdated: sms.lastUpdated || null,
    canConnect: !connected,
    canDisconnect: connected,
    canEdit: true,
    canDelete: true,
    canSettings: true,
    source: "text_messages",
  };
}

async function listSocialAccounts(dealershipId) {
  await getDealershipContext(dealershipId);
  const accounts = await SocialAccount.listByDealership(dealershipId);
  const { listGates, applyConnectGate } = require("./socialPlatformGateService");
  const { getSmsAccount } = require("./smsAccountService");
  const [gates, sms] = await Promise.all([listGates(), getSmsAccount(dealershipId)]);
  const openByName = new Map(gates.map((gate) => [gate.platform, gate.connected]));
  const socialCards = accounts
    .filter((account) => String(account.platform || "").toLowerCase() !== "whatnot")
    .map((account) => applyConnectGate(account, openByName.get(account.platform)));
  const smsCard = smsAccountCard(sms);
  return {
    accounts: smsCard ? [...socialCards, smsCard] : socialCards,
  };
}

async function updateSocialAccount(dealershipId, id, body) {
  const account = await SocialAccount.findById(id);
  if (!account || account.dealershipId !== dealershipId) {
    throw new AppError("Social account not found", 404);
  }
  if (String(body.status || "").toUpperCase() === "CONNECTED") {
    const { assertPlatformOpen } = require("./socialPlatformGateService");
    await assertPlatformOpen(account.platform);
  }
  return SocialAccount.update(id, {
    accountName: body.accountName !== undefined ? body.accountName : account.accountName,
    ownerName: body.ownerName !== undefined ? body.ownerName : account.ownerName,
    model31Source:
      body.model31Source !== undefined ? body.model31Source : account.model31Source,
    status: body.status !== undefined ? body.status : account.status,
  });
}

async function disconnectSocialAccount(dealershipId, id) {
  if (id === "sms_account") {
    const { disconnectSmsAccount } = require("./smsAccountService");
    return disconnectSmsAccount(dealershipId);
  }
  const account = await SocialAccount.findById(id);
  if (!account || account.dealershipId !== dealershipId) {
    throw new AppError("Social account not found", 404);
  }
  return SocialAccount.disconnect(id);
}

async function getCrm(dealershipId, query = {}) {
  await getDealershipContext(dealershipId);
  return bdcLeadManagerService.getOverview(dealershipId, query);
}

async function syncCrm(dealershipId) {
  await getDealershipContext(dealershipId);
  const crm = await DealershipCrm.syncNow(dealershipId);
  return { crm };
}

async function listAiContent(dealershipId, query = {}) {
  await getDealershipContext(dealershipId);
  return AiContent.listByDealership(dealershipId, query);
}

async function getAiContent(dealershipId, id) {
  const item = await AiContent.findById(id);
  if (!item || item.dealershipId !== dealershipId) {
    throw new AppError("AI content not found", 404);
  }
  return { item };
}

async function getReportsSummary(dealershipId) {
  await getDealershipContext(dealershipId);
  const stats = await Lead.getStats(dealershipId);
  const qualified = stats.qualified + stats.contacted + stats.appointment;
  const sold = stats.closed;
  const leads = stats.total;
  const appointments = stats.appointment;
  const conversionRate = leads === 0 ? 0 : Number(((sold / leads) * 100).toFixed(2));

  return {
    summary: {
      leads,
      qualified,
      appointments,
      sold,
      revenue: sold * 47500,
      conversionRate,
    },
  };
}

async function getSettings(dealershipId) {
  await getDealershipContext(dealershipId);
  const settings = await DealershipSettings.ensureDefault(dealershipId);
  return { settings };
}

async function saveSettings(dealershipId, body) {
  await getDealershipContext(dealershipId);
  const settings = await DealershipSettings.save(dealershipId, {
    leadAlerts: body.leadAlerts !== undefined ? Boolean(body.leadAlerts) : true,
    crmAutoSync: body.crmAutoSync !== undefined ? Boolean(body.crmAutoSync) : true,
    appointmentReminders:
      body.appointmentReminders !== undefined ? Boolean(body.appointmentReminders) : true,
    afterHoursRouting:
      body.afterHoursRouting !== undefined ? Boolean(body.afterHoursRouting) : false,
  });
  return { settings };
}

module.exports = {
  getDashboard,
  listLeads,
  getLead,
  setLeadStatus,
  assignLead,
  listConversations,
  getConversation,
  sendMessage,
  listSalespeople,
  listSocialAccounts,
  updateSocialAccount,
  disconnectSocialAccount,
  getCrm,
  syncCrm,
  listAiContent,
  getAiContent,
  getReportsSummary,
  getSettings,
  saveSettings,
};
