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
const { getRepLinkKit } = require("./socialBillboardService");
const { DEALER_CODE } = require("./billboardRepCodeService");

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
  // Existing assign path now also updates Billboard lock (Rule H).
  return reassignBillboardLead(dealershipId, leadId, salespersonId);
}

/**
 * Step 8: manager reassigns a lead (Mike → Sara) and changes the phone lock.
 * salespersonId null / "" → send back to DEALER pool (unlocked).
 */
async function reassignBillboardLead(dealershipId, leadId, salespersonId) {
  const lead = await assertLeadInDealership(leadId, dealershipId);
  const nextId =
    salespersonId === undefined || salespersonId === null || salespersonId === ""
      ? null
      : String(salespersonId).trim();

  if (!nextId) {
    await pool.query(
      `UPDATE leads
       SET salesperson_id = NULL,
           source_code = ?,
           locked = 0,
           assigned_at = NULL,
           dispatch_status = 'WAITING',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND dealership_id = ?`,
      [DEALER_CODE, leadId, dealershipId]
    );
    if (lead.customerPhone) {
      await pool.query(
        `UPDATE leads
         SET locked = 0
         WHERE dealership_id = ?
           AND customer_phone = ?
           AND id <> ?`,
        [dealershipId, lead.customerPhone, leadId]
      );
    }
    const updated = await Lead.findById(leadId);
    return {
      message: "Lead moved to dealership pool",
      lead: updated,
      route: "pool",
      sourceCode: DEALER_CODE,
      locked: false,
    };
  }

  let user = await User.findById(nextId);
  if (!user || user.dealershipId !== dealershipId || user.role !== "Salesperson") {
    throw new AppError("Salesperson not found in this dealership", 404);
  }
  if (!user.repCode) {
    const { ensureSalespersonRepCode } = require("./billboardRepCodeService");
    user = await ensureSalespersonRepCode(user);
  }
  if (!user.repCode) {
    throw new AppError("Salesperson has no Billboard code", 400);
  }

  // Move this lead to the new rep and lock it.
  await pool.query(
    `UPDATE leads
     SET salesperson_id = ?,
         source_code = ?,
         locked = 1,
         assigned_at = COALESCE(assigned_at, NOW()),
         dispatch_status = 'ASSIGNED',
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND dealership_id = ?`,
    [user.id, user.repCode, leadId, dealershipId]
  );

  // Rule H: future texts from this phone follow the new lock.
  if (lead.customerPhone) {
    await pool.query(
      `UPDATE leads
       SET salesperson_id = ?,
           source_code = ?,
           locked = 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE dealership_id = ?
         AND customer_phone = ?
         AND locked = 1`,
      [user.id, user.repCode, dealershipId, lead.customerPhone]
    );
  }

  const updated = await Lead.findById(leadId);
  return {
    message: `Lead reassigned to ${user.name}`,
    lead: updated,
    route: "assigned",
    sourceCode: user.repCode,
    salespersonId: user.id,
    salespersonName: user.name,
    locked: true,
  };
}

async function listConversations(dealershipId, query = {}) {
  await getDealershipContext(dealershipId);
  const search = String(query.search || "").trim();
  const conversations = await Conversation.listConversationLeads(dealershipId, search);
  // STEP 6 FE: small appointment time on Inbox list
  const { getLeadAppointmentSummaries } = require("./appointmentReminderService");
  const apptMap = await getLeadAppointmentSummaries(
    (conversations || []).map((row) => row.leadId || row.id)
  );
  const { getTakeoverSummaryForLead } = require("./collisionGuardService");
  const [[dealerTz]] = await pool.query(
    `SELECT timezone FROM dealerships WHERE id = ? LIMIT 1`,
    [dealershipId]
  );
  const timezone = dealerTz?.timezone || "America/New_York";

  const { getRedirectSummaryForLead } = require("./aiBuyerRedirectService");
  const withAppt = await Promise.all(
    (conversations || []).map(async (row) => {
      const appointment = apptMap.get(row.leadId || row.id) || null;
      const takeover = await getTakeoverSummaryForLead(
        {
          id: row.leadId || row.id,
          dealershipId,
          customerPhone: row.customerPhone,
          humanTakeover: row.humanTakeover,
        },
        timezone
      );
      const redirect = await getRedirectSummaryForLead({
        id: row.leadId || row.id,
        dealershipId,
        customerPhone: row.customerPhone,
      });
      const appointmentTime = appointment?.label || null;
      return {
        ...row,
        appointment,
        appointmentTime,
        appointmentLabel: appointmentTime,
        copyNote: appointmentTime
          ? `${row.copyNote || ""}\nAppointment: ${appointmentTime}`.trim()
          : row.copyNote,
        ...takeover,
        ...redirect,
      };
    })
  );
  return { conversations: withAppt, threads: withAppt, search };
}

function threadExtrasFromLead(lead, messages = [], voiceCall = null) {
  const last = [...messages].reverse().find((item) => item.message) || null;
  const lastChannel =
    Conversation.normalizeChannel(last?.channel) ||
    (lead.customerPhone ? "sms" : lead.customerEmail ? "email" : "sms");
  const channelInfo = Conversation.channelBadge(lastChannel);
  const buyerTier = lead.buyerTier || "REGULAR";
  const onLot = Boolean(lead.onLot || lead.vipOnLot);
  const copyNote = Conversation.buildCopyNote(
    {
      customer_name: lead.customerName,
      customer_phone: lead.customerPhone,
      customer_email: lead.customerEmail,
      vehicle: lead.vehicle,
      source_code: lead.sourceCode,
      salesperson_name: lead.salesperson,
      status: lead.status,
      on_lot: onLot ? 1 : 0,
      buyer_tier: buyerTier,
      last_message: last?.message || "",
    },
    {
      channel: channelInfo.channel,
      buyerTier,
      voiceDuration: voiceCall?.duration_seconds,
      voiceSummary: voiceCall?.summary || "",
    }
  );
  return {
    // Step 12 inbox badges
    buyerTier,
    tierBadge: buyerTier,
    tierLabel: buyerTier === "ADVOCATE" ? "🟣 ADVOCATE" : "🔵 REGULAR",
    isAdvocate: buyerTier === "ADVOCATE",
    channel: channelInfo.channel,
    channelBadge: channelInfo.channelBadge,
    channelLabel: channelInfo.channelLabel,
    copyNote,
    voiceDuration: voiceCall?.duration_seconds != null ? Number(voiceCall.duration_seconds) : null,
    voiceSummary: voiceCall?.summary || "",
    voiceCallId: voiceCall?.id || null,
    voiceRecordingUrl: voiceCall?.recording_url || "",
    voiceTranscript: voiceCall?.transcript || "",
    voiceTransferredTo: voiceCall?.transferred_to || "",
    voiceMissed: Boolean(Number(voiceCall?.missed)),
    voiceLeadId: voiceCall?.lead_id || lead.id || null,
    humanTakeover: Boolean(lead.humanTakeover),
    sourceCode: lead.sourceCode || "DEALER",
    locked: Boolean(lead.locked),
    onLot,
    vipOnLot: onLot,
    onLotBadge: onLot ? "VIP ON LOT" : "",
    vipOnLotBadge: onLot ? "🟠 VIP ON LOT" : "",
    badges: {
      tier: buyerTier,
      tierLabel: buyerTier === "ADVOCATE" ? "🟣 ADVOCATE" : "🔵 REGULAR",
      vipOnLot: onLot ? "VIP ON LOT" : null,
      channel: channelInfo.channelBadge,
    },
  };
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
  const { latestVoiceCallForLead } = require("./voiceCallClose");
  const voiceCall = await latestVoiceCallForLead(lead.id);
  const { getLeadAppointmentSummary } = require("./appointmentReminderService");
  const appointment = await getLeadAppointmentSummary(lead.id);
  const extras = threadExtrasFromLead(lead, messages, voiceCall);
  if (appointment?.label) {
    extras.copyNote = `${extras.copyNote || ""}\nAppointment: ${appointment.label}`.trim();
  }
  // STEP 8 FE: "Human until [time]" on the thread
  const { getTakeoverSummaryForLead } = require("./collisionGuardService");
  const [[dealerTz]] = await pool.query(
    `SELECT timezone FROM dealerships WHERE id = ? LIMIT 1`,
    [dealershipId]
  );
  const takeover = await getTakeoverSummaryForLead(
    lead,
    dealerTz?.timezone || "America/New_York"
  );
  // STEP 7 FE: optional Inbox badge "AI redirect: Turn 1 / 2 / 3"
  const { getRedirectSummaryForLead } = require("./aiBuyerRedirectService");
  const redirect = await getRedirectSummaryForLead(lead);
  return {
    lead: {
      ...lead,
      ...extras,
      appointment,
      appointmentTime: appointment?.label || null,
      appointmentLabel: appointment?.label || null,
      ...takeover,
      ...redirect,
    },
    appointment,
    appointmentTime: appointment?.label || null,
    appointmentLabel: appointment?.label || null,
    ...takeover,
    ...redirect,
    messages,
    search,
    ...extras,
  };
}

async function setHumanTakeover(dealershipId, leadId, body = {}) {
  const lead = await assertLeadInDealership(leadId, dealershipId);
  const raw =
    body.humanTakeover !== undefined
      ? body.humanTakeover
      : body.takeover !== undefined
        ? body.takeover
        : body.enabled;
  if (raw === undefined) {
    throw new AppError("humanTakeover is required (true/false)", 400);
  }
  const on = raw === true || raw === 1 || String(raw).toLowerCase() === "true" || String(raw) === "1";
  await pool.query(`UPDATE leads SET human_takeover = ? WHERE id = ? AND dealership_id = ?`, [
    on ? 1 : 0,
    lead.id,
    dealershipId,
  ]);

  // STEP 8: toggle works alongside Collision Guard — ON starts 48h pause; OFF clears it.
  try {
    const {
      activateHumanTakeover,
      clearHumanTakeover,
      getTakeoverSummaryForLead,
    } = require("./collisionGuardService");
    if (on && lead.customerPhone) {
      await activateHumanTakeover({
        dealershipId,
        buyerPhone: lead.customerPhone,
        leadId: lead.id,
        reason: "inbox_toggle",
        vehicleName: lead.vehicle || "",
      });
    } else if (!on && lead.customerPhone) {
      await clearHumanTakeover({
        dealershipId,
        buyerPhone: lead.customerPhone,
        leadId: lead.id,
      });
    }
    const updated = await assertLeadInDealership(leadId, dealershipId);
    const [[dealerTz]] = await pool.query(
      `SELECT timezone FROM dealerships WHERE id = ? LIMIT 1`,
      [dealershipId]
    );
    const takeover = await getTakeoverSummaryForLead(
      updated,
      dealerTz?.timezone || "America/New_York"
    );
    return {
      message: on
        ? "Human Takeover ON — AI paused for 48h"
        : "Human Takeover OFF — AI can reply again",
      leadId: updated.id,
      humanTakeover: Boolean(takeover.humanTakeover),
      ...takeover,
      lead: { ...updated, ...takeover },
    };
  } catch (err) {
    console.error("[COLLISION] Toggle sync failed:", err.message);
  }

  const updated = await assertLeadInDealership(leadId, dealershipId);
  return {
    message: on
      ? "Human Takeover ON — AI will stop auto-replies for this lead"
      : "Human Takeover OFF — AI can reply again",
    leadId: updated.id,
    humanTakeover: Boolean(updated.humanTakeover),
    lead: updated,
  };
}

/**
 * Step 13: manager toggle REGULAR ↔ ADVOCATE (badge changes on inbox).
 */
async function setLeadLanguagePreference(dealershipId, leadId, body = {}) {
  const lead = await assertLeadInDealership(leadId, dealershipId);
  const raw =
    body.language !== undefined
      ? body.language
      : body.preferredLanguage !== undefined
        ? body.preferredLanguage
        : body.preferred_language;

  let nextLang = "en";
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const clean = String(raw).trim().toLowerCase();
    if (clean === "en" || clean === "english" || clean === "en-us") {
      nextLang = "en";
    } else if (clean === "es" || clean === "spanish" || clean === "español" || clean === "espanol" || clean === "es-us") {
      nextLang = "es";
    } else {
      throw new AppError("Language must be 'en' or 'es'", 400);
    }
  }

  const { setLeadLanguage } = require("./languageService");
  await setLeadLanguage(lead.id, nextLang);

  return {
    leadId: lead.id,
    dealershipId,
    preferredLanguage: nextLang,
    preferred_language: nextLang,
  };
}

async function setBuyerTier(dealershipId, leadId, body = {}, actor = null) {
  const lead = await assertLeadInDealership(leadId, dealershipId);

  // Portal is Dealership Admin/Manager (+ Super Admin View Rooftop). Block other roles if present.
  const role = String(actor?.role || "").trim();
  const allowed =
    !role ||
    role === "Dealership Admin" ||
    role === "Dealership Manager" ||
    (role === "Super Admin" && Boolean(actor?.viewingRooftop || actor?.dealershipId));
  if (!allowed) {
    throw new AppError("Only a dealership manager can change buyer tier", 403);
  }

  const Lead = require("../models/Lead");
  let nextTier = null;

  if (body.buyerTier !== undefined || body.tier !== undefined || body.buyer_tier !== undefined) {
    nextTier = Lead.normalizeBuyerTier(
      body.buyerTier !== undefined
        ? body.buyerTier
        : body.tier !== undefined
          ? body.tier
          : body.buyer_tier
    );
  } else if (body.advocate !== undefined || body.isAdvocate !== undefined) {
    const raw = body.advocate !== undefined ? body.advocate : body.isAdvocate;
    const on =
      raw === true || raw === 1 || String(raw).toLowerCase() === "true" || String(raw) === "1";
    nextTier = on ? "ADVOCATE" : "REGULAR";
  } else if (body.toggle === true || String(body.toggle).toLowerCase() === "true") {
    nextTier = Lead.normalizeBuyerTier(lead.buyerTier) === "ADVOCATE" ? "REGULAR" : "ADVOCATE";
  }

  if (!nextTier) {
    throw new AppError(
      "buyerTier is required (REGULAR or ADVOCATE). Or send advocate: true/false / toggle: true",
      400
    );
  }

  const updated = await Lead.setBuyerTier(lead.id, nextTier);
  const badges = {
    tier: updated.buyerTier,
    tierLabel: updated.tierLabel,
    vipOnLot: updated.onLot ? "VIP ON LOT" : null,
  };

  return {
    message:
      updated.buyerTier === "ADVOCATE"
        ? "Buyer set to ADVOCATE"
        : "Buyer set to REGULAR",
    leadId: updated.id,
    buyerTier: updated.buyerTier,
    tierBadge: updated.tierBadge,
    tierLabel: updated.tierLabel,
    isAdvocate: updated.isAdvocate,
    badges,
    lead: updated,
  };
}

async function sendMessage(dealershipId, leadId, body) {
  const lead = await assertLeadInDealership(leadId, dealershipId);
  if (!body.message || String(body.message).trim() === "") {
    throw new AppError("message is required", 400);
  }
  const senderType = body.senderType || "STAFF";
  if (!["CUSTOMER", "AI", "STAFF"].includes(senderType)) {
    throw new AppError("senderType must be CUSTOMER, AI, or STAFF", 400);
  }
  const text = String(body.message).trim();
  const channel =
    Conversation.normalizeChannel(body.channel) ||
    (lead.customerPhone ? "sms" : "email");
  const { sendFacebookReplyToLead } = require("./facebookReplyService");
  const facebook = await sendFacebookReplyToLead(leadId, text);
  if (facebook.sent) return facebook.message;
  if (senderType !== "CUSTOMER" && channel === "sms") {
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
    channel,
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
      repCode: user.repCode || null,
      isActive: user.isActive !== false,
    });
  }

  return { salespeople, pagination: result.pagination };
}

/**
 * Step 6 Manager API: DEALER + every rep with code, link, QR, lead count, active flag.
 */
async function listBillboardReps(dealershipId) {
  await getDealershipContext(dealershipId);
  const kit = await getRepLinkKit(dealershipId);

  const [poolCountRows] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM leads
     WHERE dealership_id = ?
       AND source_code = ?`,
    [dealershipId, DEALER_CODE]
  );

  const dealer = {
    ...kit.dealer,
    leadCount: Number(poolCountRows[0]?.total) || 0,
    lead_count: Number(poolCountRows[0]?.total) || 0,
  };

  const reps = [];
  for (const rep of kit.reps || []) {
    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM leads
       WHERE dealership_id = ?
         AND salesperson_id = ?`,
      [dealershipId, rep.salespersonId]
    );
    const leadCount = Number(countRows[0]?.total) || 0;
    reps.push({
      id: rep.salespersonId,
      salespersonId: rep.salespersonId,
      name: rep.name,
      code: rep.code,
      repCode: rep.code,
      isActive: Boolean(rep.isActive),
      is_active: Boolean(rep.isActive),
      phone: kit.phone || "",
      sms_body: rep.sms_body,
      sms_link: rep.sms_link,
      sms_deep_link: rep.sms_deep_link,
      qr_code_url: rep.qr_code_url,
      leadCount,
      lead_count: leadCount,
    });
  }

  return {
    dealership_id: kit.dealership_id,
    dealership_name: kit.dealership_name,
    phone: kit.phone || "",
    display_phone: kit.display_phone || "",
    dealer,
    reps,
  };
}

/**
 * Step 6: manager active/inactive toggle (Rule G).
 * Inactive → new REP texts go to dealership pool.
 */
async function setBillboardRepActive(dealershipId, salespersonId, isActive) {
  await getDealershipContext(dealershipId);
  if (!salespersonId) throw new AppError("salespersonId is required", 400);
  if (typeof isActive !== "boolean") {
    throw new AppError("isActive must be true or false", 400);
  }

  const user = await User.findById(salespersonId);
  if (!user || user.dealershipId !== dealershipId || user.role !== "Salesperson") {
    throw new AppError("Salesperson not found in this dealership", 404);
  }

  await pool.query(
    `UPDATE users SET is_active = ? WHERE id = ? AND dealership_id = ?`,
    [isActive ? 1 : 0, salespersonId, dealershipId]
  );

  const data = await listBillboardReps(dealershipId);
  const updated = (data.reps || []).find((r) => r.id === salespersonId) || null;
  return {
    message: isActive ? "Salesperson set to Active" : "Salesperson set to Inactive",
    rep: updated,
    dealer: data.dealer,
    reps: data.reps,
  };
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
    seniorCloserMobile: sms.seniorCloserMobile || "",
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
  // STEP 8 FE: optional dealer email domain (Collision Guard email pause)
  const { getDealerEmailDomain } = require("./collisionGuardService");
  const emailDomain = await getDealerEmailDomain(dealershipId);
  return {
    settings: {
      ...settings,
      emailDomain,
      email_domain: emailDomain,
      dealerEmailDomain: emailDomain,
    },
  };
}

async function saveSettings(dealershipId, body = {}) {
  await getDealershipContext(dealershipId);
  // Partial save — only sent fields change (keeps OEM disclaimer / toggles on refresh).
  const payload = {};
  if (body.leadAlerts !== undefined) payload.leadAlerts = Boolean(body.leadAlerts);
  if (body.crmAutoSync !== undefined) payload.crmAutoSync = Boolean(body.crmAutoSync);
  if (body.appointmentReminders !== undefined) {
    payload.appointmentReminders = Boolean(body.appointmentReminders);
  }
  if (body.afterHoursRouting !== undefined) {
    payload.afterHoursRouting = Boolean(body.afterHoursRouting);
  }
  if (body.oemLegalDisclaimer !== undefined || body.oem_legal_disclaimer !== undefined) {
    payload.oemLegalDisclaimer =
      body.oemLegalDisclaimer !== undefined
        ? body.oemLegalDisclaimer
        : body.oem_legal_disclaimer;
  }
  const settings = await DealershipSettings.save(dealershipId, payload);

  let emailDomain;
  if (
    body.emailDomain !== undefined ||
    body.email_domain !== undefined ||
    body.dealerEmailDomain !== undefined
  ) {
    const { setDealerEmailDomain, getDealerEmailDomain } = require("./collisionGuardService");
    emailDomain = await setDealerEmailDomain(
      dealershipId,
      body.emailDomain !== undefined
        ? body.emailDomain
        : body.dealerEmailDomain !== undefined
          ? body.dealerEmailDomain
          : body.email_domain
    );
  } else {
    const { getDealerEmailDomain } = require("./collisionGuardService");
    emailDomain = await getDealerEmailDomain(dealershipId);
  }

  return {
    message: "Settings saved",
    settings: {
      ...settings,
      emailDomain,
      email_domain: emailDomain,
      dealerEmailDomain: emailDomain,
    },
  };
}

module.exports = {
  getDashboard,
  listLeads,
  getLead,
  setLeadStatus,
  assignLead,
  listConversations,
  getConversation,
  setHumanTakeover,
  setBuyerTier,
  setLeadLanguagePreference,
  sendMessage,
  listSalespeople,
  listBillboardReps,
  setBillboardRepActive,
  reassignBillboardLead,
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
