const Lead = require("../models/Lead");
const User = require("../models/User");
const Conversation = require("../models/Conversation");
const Appointment = require("../models/Appointment");
const SoldDeal = require("../models/SoldDeal");
const SalespersonScript = require("../models/SalespersonScript");
const pool = require("../config/database");
const { randomUUID } = require("crypto");
const AppError = require("../utils/AppError");
const { assertStatusChangeAllowed } = require("./salespersonGuardService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");
const { LEAD_STATUSES } = require("../utils/constants");
const { getRepLinkKit } = require("./socialBillboardService");
const { ensureSalespersonRepCode } = require("./billboardRepCodeService");
const { gateUiNote, auditSuccessfulTurn } = require("./m31IntegrityService");

async function assertOwnLead(leadId, salespersonId) {
  const lead = await Lead.findById(leadId);
  if (!lead || lead.salespersonId !== salespersonId) {
    throw new AppError("Lead not found", 404);
  }
  return lead;
}

async function setPresence(userId, presence) {
  const value = String(presence || "").toUpperCase();
  if (!["ONLINE", "OFFLINE", "BUSY"].includes(value)) {
    throw new AppError("presence must be ONLINE, OFFLINE, or BUSY", 400);
  }
  const user = await User.updatePresence(userId, value);
  return {
    id: user.id,
    name: user.name,
    presence: user.presence,
  };
}

async function getDashboard(user) {
  const salespersonId = user.id;
  const appointmentStats = await Appointment.getStats(salespersonId);
  const commission = await SoldDeal.getCommissionSummary(salespersonId);

  const myLeads = await Lead.list({ salespersonId, page: 1, limit: 100 });
  const accepted = myLeads.leads.filter(
    (l) => l.dispatchStatus === "ACCEPTED" || l.status === "CONTACTED"
  ).length;
  const todayLeads = myLeads.pagination.total;
  const customersOnLot = myLeads.leads.filter((lead) => lead.onLot).length;

  const upcoming = await Appointment.listBySalesperson(salespersonId, {
    page: 1,
    limit: 5,
  });
  const recentDeals = await SoldDeal.listBySalesperson(salespersonId, {
    page: 1,
    limit: 5,
  });
  const pendingScripts = await SalespersonScript.list({
    salespersonId,
    status: "PENDING",
    page: 1,
    limit: 10,
  });

  return {
    presence: user.presence || "OFFLINE",
    dealership: user.dealershipName || "Unassigned",
    stats: {
      todaysAppointments: appointmentStats.today,
      upcoming: appointmentStats.upcoming,
      soldThisMonth: commission.currentMonthSales,
      commission: commission.currentMonthCommission,
      todaysLeads: todayLeads,
      accepted,
      declined: 0,
      appointments: appointmentStats.confirmed,
      pendingScripts: pendingScripts.pagination.total,
      customersOnLot,
    },
    pendingScripts: pendingScripts.scripts,
    commissionSummary: {
      thisMonth: commission.currentMonthCommission,
      pending: commission.pendingCommission,
    },
    todaysAppointments: upcoming.appointments.filter((a) => {
      const today = new Date().toISOString().slice(0, 10);
      const date = a.date ? String(a.date).slice(0, 10) : "";
      return date === today;
    }),
    upcomingAppointments: upcoming.appointments,
    recentSoldDeals: recentDeals.deals,
  };
}

async function listIncomingLeads(salespersonId, query) {
  return Lead.list({
    salespersonId,
    dispatchStatus: "ASSIGNED",
    search: query.search || "",
    page: query.page,
    limit: query.limit,
  });
}

async function acceptLead(salespersonId, leadId) {
  const lead = await Lead.findById(leadId);
  if (!lead || lead.salespersonId !== salespersonId) {
    throw new AppError("Incoming lead not found", 404);
  }
  if (lead.dispatchStatus !== "ASSIGNED") {
    throw new AppError("Lead is not waiting for acceptance", 400);
  }
  return Lead.acceptAssignment(leadId);
}

async function declineLead(salespersonId, leadId) {
  const lead = await Lead.findById(leadId);
  if (!lead || lead.salespersonId !== salespersonId) {
    throw new AppError("Incoming lead not found", 404);
  }
  return Lead.assignSalesperson(leadId, null);
}

async function listMyLeads(salespersonId, query) {
  const statusMap = {
    New: "NEW",
    Contacted: "CONTACTED",
    Appointment: "APPOINTMENT",
    Sold: "CLOSED",
    "Not Sold": "CLOSED",
  };
  let status = "";
  if (query.status && query.status !== "All") {
    status = statusMap[query.status] || String(query.status).toUpperCase();
  }
  return Lead.list({
    salespersonId,
    status,
    search: query.search || "",
    page: query.page,
    limit: query.limit,
  });
}

async function getLead(salespersonId, leadId) {
  const lead = await assertOwnLead(leadId, salespersonId);
  const salesScript = await SalespersonScript.findLatestByLead(
    leadId,
    salespersonId
  );
  return { lead, salesScript };
}

async function assertOwnScript(scriptId, salespersonId) {
  const script = await SalespersonScript.findById(scriptId);
  if (!script || script.salespersonId !== salespersonId) {
    throw new AppError("Script not found", 404);
  }
  return script;
}

async function listScripts(salespersonId, query = {}) {
  return SalespersonScript.list({
    salespersonId,
    status: query.status || "",
    leadId: query.leadId || "",
    page: query.page,
    limit: query.limit,
  });
}

async function getScript(salespersonId, scriptId) {
  return assertOwnScript(scriptId, salespersonId);
}

async function approveScript(salespersonId, scriptId) {
  await assertOwnScript(scriptId, salespersonId);
  return SalespersonScript.update(scriptId, {
    status: "APPROVED",
    approvedAt: new Date(),
  });
}

async function updateScript(salespersonId, scriptId, body = {}) {
  await assertOwnScript(scriptId, salespersonId);
  const scriptText = body.script != null ? String(body.script) : "";
  const captionText = body.caption != null ? String(body.caption) : "";
  if (!scriptText.trim()) {
    throw new AppError("script is required", 400);
  }
  if (!captionText.trim()) {
    throw new AppError("caption is required", 400);
  }
  const patch = {
    script: scriptText.trim(),
    caption: captionText.trim(),
    status: "EDITED",
  };
  if (body.cta !== undefined) {
    patch.cta = body.cta == null ? null : String(body.cta).trim();
  }
  return SalespersonScript.update(scriptId, patch);
}

async function getPublicScript(token) {
  const script = await SalespersonScript.findByToken(token);
  if (!script) {
    throw new AppError("Script not found", 404);
  }
  return script;
}

async function approvePublicScript(token) {
  const script = await SalespersonScript.findByToken(token);
  if (!script) {
    throw new AppError("Script not found", 404);
  }
  return SalespersonScript.update(script.id, {
    status: "APPROVED",
    approvedAt: new Date(),
  });
}

async function setLeadStatus(salespersonId, leadId, status) {
  await assertOwnLead(leadId, salespersonId);
  await assertStatusChangeAllowed(leadId, status);
  if (!LEAD_STATUSES.includes(status)) {
    throw new AppError(`status must be one of: ${LEAD_STATUSES.join(", ")}`, 400);
  }
  return Lead.updateStatus(leadId, status);
}

async function addNote(salespersonId, leadId, noteText) {
  const lead = await assertOwnLead(leadId, salespersonId);
  if (!noteText || String(noteText).trim() === "") {
    throw new AppError("note is required", 400);
  }
  const text = String(noteText).trim();
  const gate = await gateUiNote({
    dealershipId: lead.dealershipId,
    leadId,
    authorId: salespersonId,
    noteText: text,
  });
  const id = `note_${randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO lead_notes (id, lead_id, user_id, note) VALUES (?, ?, ?, ?)`,
    [id, leadId, salespersonId, text]
  );
  try {
    await auditSuccessfulTurn({
      dealershipId: lead.dealershipId,
      channel: "ui_note",
      text,
      authorId: salespersonId,
      leadId,
      screen4Flagged: gate.flagForScreen4,
      modelOutput: { status: "note_saved", noteId: id },
    });
  } catch (err) {
    console.error("[INTEGRITY] UI note audit failed:", err.message);
  }
  const [rows] = await pool.query(`SELECT * FROM lead_notes WHERE id = ?`, [id]);
  return {
    id: rows[0].id,
    leadId: rows[0].lead_id,
    note: rows[0].note,
    createdAt: rows[0].created_at,
  };
}

async function markSold(salespersonId, leadId, body = {}) {
  const lead = await assertOwnLead(leadId, salespersonId);
  await Lead.updateStatus(leadId, "CLOSED");
  const deal = await SoldDeal.create({
    leadId: lead.id,
    salespersonId,
    dealershipId: lead.dealershipId,
    customerName: lead.customerName,
    vehicle: lead.vehicle,
    dealAmount: body.dealAmount || 50000,
    paymentMethod: body.paymentMethod || "Finance",
    commissionStatus: "PENDING",
  });
  return { lead: await Lead.findById(leadId), deal };
}

async function markNotSold(salespersonId, leadId) {
  await assertOwnLead(leadId, salespersonId);
  await assertStatusChangeAllowed(leadId, "CLOSED");
  return Lead.updateStatus(leadId, "CLOSED");
}

async function listConversations(salespersonId) {
  const [rows] = await pool.query(
    `SELECT l.id, l.customer_name, l.vehicle, l.budget, l.timeline, l.status, l.on_lot, l.on_lot_at,
      (SELECT message FROM conversation_messages cm
       WHERE cm.lead_id = l.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message
     FROM leads l
     WHERE l.salesperson_id = ?
     ORDER BY l.on_lot DESC, l.updated_at DESC`,
    [salespersonId]
  );
  return {
    conversations: rows.map((row) => ({
      leadId: row.id,
      customerName: row.customer_name,
      vehicle: row.vehicle || "",
      budget: row.budget || "",
      timeline: row.timeline || "",
      status: row.status,
      onLot: Boolean(Number(row.on_lot)),
      onLotAt: row.on_lot_at || null,
      onLotBadge: Number(row.on_lot) ? "Customer on lot" : "",
      lastMessage: row.last_message || "",
    })),
  };
}

async function getConversation(salespersonId, leadId) {
  const lead = await assertOwnLead(leadId, salespersonId);
  const { listFacebookMessagesForLead, messagesForConversation } = require("./facebookReplyService");
  const [localMessages, facebookMessages] = await Promise.all([
    Conversation.listByLead(leadId),
    listFacebookMessagesForLead(leadId),
  ]);
  return {
    lead,
    messages: messagesForConversation(localMessages, facebookMessages),
  };
}

async function sendMessage(salespersonId, leadId, body) {
  const lead = await assertOwnLead(leadId, salespersonId);
  if (!body.message || String(body.message).trim() === "") {
    throw new AppError("message is required", 400);
  }
  const text = String(body.message).trim();
  const senderType = body.senderType || "STAFF";
  const { sendFacebookReplyToLead } = require("./facebookReplyService");
  const facebook = await sendFacebookReplyToLead(leadId, text);
  if (facebook.sent) return facebook.message;
  if (senderType !== "CUSTOMER") {
    const guard = await tcpaConsentGuard({
      dealershipId: lead.dealershipId,
      leadId: lead.id,
      phone: lead.customerPhone,
      path: "salesperson_portal_manual_send",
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
  return Conversation.createMessage({
    leadId,
    senderType,
    message: text,
    channel: lead.customerPhone ? "sms" : "email",
  });
}

async function listAppointments(salespersonId, query) {
  const [result, stats] = await Promise.all([
    Appointment.listBySalesperson(salespersonId, {
      search: query.search || "",
      status: query.status || "",
      page: query.page,
      limit: query.limit,
    }),
    Appointment.getStats(salespersonId),
  ]);
  return { ...result, stats };
}

async function getAppointment(salespersonId, id) {
  const appointment = await Appointment.findById(id);
  if (!appointment || appointment.salespersonId !== salespersonId) {
    throw new AppError("Appointment not found", 404);
  }
  return appointment;
}

async function createAppointment(user, body) {
  if (!body.customerName || String(body.customerName).trim() === "") {
    throw new AppError("Customer is required", 400);
  }
  if (!body.date || !body.time) {
    throw new AppError("Date and time are required", 400);
  }
  if (body.leadId) {
    await assertOwnLead(body.leadId, user.id);
  }
  return Appointment.create({
    leadId: body.leadId || null,
    salespersonId: user.id,
    dealershipId: user.dealershipId || null,
    customerName: String(body.customerName).trim(),
    vehicle: body.vehicle || "",
    appointmentType: body.appointmentType || "Test Drive",
    date: body.date,
    time: body.time,
    timezone: body.timezone || undefined,
    notes: body.notes || "",
    status: "SCHEDULED",
  });
}

async function listSoldDeals(salespersonId, query) {
  return SoldDeal.listBySalesperson(salespersonId, {
    page: query.page,
    limit: query.limit,
  });
}

async function getSoldDeal(salespersonId, id) {
  const deal = await SoldDeal.findById(id);
  if (!deal || deal.salespersonId !== salespersonId) {
    throw new AppError("Sold deal not found", 404);
  }
  return deal;
}

async function getCommission(salespersonId) {
  const summary = await SoldDeal.getCommissionSummary(salespersonId);
  const history = await SoldDeal.listBySalesperson(salespersonId, {
    page: 1,
    limit: 50,
  });
  return { summary, history: history.deals };
}

/**
 * Step 7: Salesperson "My Social Billboard" link — code, SMS link, QR only for them.
 */
async function getMyBillboardLink(user) {
  if (!user?.id) throw new AppError("Salesperson required", 400);
  let me = await User.findById(user.id);
  if (!me || me.role !== "Salesperson") {
    throw new AppError("Salesperson not found", 404);
  }
  if (!me.dealershipId) {
    throw new AppError("No dealership assigned to this salesperson", 400);
  }

  me = await ensureSalespersonRepCode(me);
  if (!me.repCode) {
    throw new AppError("Could not assign a Billboard code for this salesperson", 500);
  }

  const kit = await getRepLinkKit(me.dealershipId);
  const mine =
    (kit.reps || []).find((r) => r.salespersonId === me.id || r.code === me.repCode) || null;
  if (!mine) {
    throw new AppError("Billboard link not found for this salesperson", 404);
  }

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM leads WHERE dealership_id = ? AND salesperson_id = ?`,
    [me.dealershipId, me.id]
  );

  return {
    title: "My Social Billboard",
    salespersonId: me.id,
    name: me.name,
    dealershipId: me.dealershipId,
    dealership_name: kit.dealership_name || "",
    phone: kit.phone || "",
    display_phone: kit.display_phone || "",
    code: mine.code,
    repCode: mine.code,
    isActive: Boolean(mine.isActive),
    sms_body: mine.sms_body,
    sms_link: mine.sms_link,
    sms_deep_link: mine.sms_deep_link,
    qr_code_url: mine.qr_code_url,
    bioLink: mine.bioLink || "",
    bioText: mine.bioText || mine.sms_body || "",
    leadCount: Number(countRows[0]?.total) || 0,
    lead_count: Number(countRows[0]?.total) || 0,
    copy_text: mine.sms_link,
  };
}

module.exports = {
  setPresence,
  getDashboard,
  listIncomingLeads,
  acceptLead,
  declineLead,
  listMyLeads,
  getLead,
  listScripts,
  getScript,
  approveScript,
  updateScript,
  getPublicScript,
  approvePublicScript,
  setLeadStatus,
  addNote,
  markSold,
  markNotSold,
  listConversations,
  getConversation,
  sendMessage,
  listAppointments,
  getAppointment,
  createAppointment,
  listSoldDeals,
  getSoldDeal,
  getCommission,
  getMyBillboardLink,
};
