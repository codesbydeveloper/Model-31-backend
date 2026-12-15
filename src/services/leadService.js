const Lead = require("../models/Lead");
const Dealership = require("../models/Dealership");
const User = require("../models/User");
const AppError = require("../utils/AppError");
const { assertStatusChangeAllowed } = require("./salespersonGuardService");
const pool = require("../config/database");
const { randomUUID } = require("crypto");
const {
  LEAD_STATUSES,
  LEAD_TIERS,
  LEAD_PIPELINES,
  LEAD_FINANCING,
} = require("../utils/constants");
const { gateUiNote, auditSuccessfulTurn } = require("./m31IntegrityService");

function validatePayload(body, { partial = false } = {}) {
  if (!partial && (!body.customerName || String(body.customerName).trim() === "")) {
    throw new AppError("Customer name is required", 400);
  }
  if (body.status && !LEAD_STATUSES.includes(body.status)) {
    throw new AppError(`status must be one of: ${LEAD_STATUSES.join(", ")}`, 400);
  }
  if (body.tier && !LEAD_TIERS.includes(body.tier)) {
    throw new AppError(`tier must be one of: ${LEAD_TIERS.join(", ")}`, 400);
  }
  if (body.pipeline && !LEAD_PIPELINES.includes(body.pipeline)) {
    throw new AppError(`pipeline must be one of: ${LEAD_PIPELINES.join(", ")}`, 400);
  }
  if (body.financing && !LEAD_FINANCING.includes(body.financing)) {
    throw new AppError(`financing must be one of: ${LEAD_FINANCING.join(", ")}`, 400);
  }
  if (body.score !== undefined && body.score !== null) {
    const score = Number(body.score);
    if (Number.isNaN(score) || score < 0 || score > 100) {
      throw new AppError("score must be a number between 0 and 100", 400);
    }
  }
}

async function listLeads(query) {
  const [result, stats] = await Promise.all([
    Lead.list({
      page: query.page,
      limit: query.limit,
    }),
    Lead.getStats(),
  ]);
  return { ...result, stats };
}

async function getLead(id) {
  const lead = await Lead.findById(id);
  if (!lead) {
    throw new AppError("Lead not found", 404);
  }
  return lead;
}

async function createLead(body) {
  validatePayload(body);
  if (body.dealershipId) {
    const dealership = await Dealership.findById(body.dealershipId);
    if (!dealership) throw new AppError("Dealership not found", 404);
  }
  if (body.salespersonId) {
    const user = await User.findById(body.salespersonId);
    if (!user) throw new AppError("Salesperson not found", 404);
  }
  return Lead.create({
    ...body,
    customerName: String(body.customerName).trim(),
    score: body.score !== undefined ? Number(body.score) : 0,
  });
}

async function updateLead(id, body) {
  const current = await getLead(id);
  if (
    body.status !== undefined &&
    String(body.status).toUpperCase() !== String(current.status).toUpperCase()
  ) {
    await assertStatusChangeAllowed(id, body.status);
  }
  validatePayload({ ...current, ...body });
  if (body.dealershipId) {
    const dealership = await Dealership.findById(body.dealershipId);
    if (!dealership) throw new AppError("Dealership not found", 404);
  }
  if (body.salespersonId) {
    const user = await User.findById(body.salespersonId);
    if (!user) throw new AppError("Salesperson not found", 404);
  }
  return Lead.update(id, {
    customerName:
      body.customerName !== undefined
        ? String(body.customerName).trim()
        : current.customerName,
    customerPhone:
      body.customerPhone !== undefined ? body.customerPhone : current.customerPhone,
    customerEmail:
      body.customerEmail !== undefined ? body.customerEmail : current.customerEmail,
    vehicle: body.vehicle !== undefined ? body.vehicle : current.vehicle,
    budget: body.budget !== undefined ? body.budget : current.budget,
    timeline: body.timeline !== undefined ? body.timeline : current.timeline,
    location: body.location !== undefined ? body.location : current.location,
    financing: body.financing !== undefined ? body.financing : current.financing,
    score: body.score !== undefined ? Number(body.score) : current.score,
    tier: body.tier !== undefined ? body.tier : current.tier,
    status: body.status !== undefined ? body.status : current.status,
    dealershipId:
      body.dealershipId !== undefined ? body.dealershipId : current.dealershipId,
    salespersonId:
      body.salespersonId !== undefined ? body.salespersonId : current.salespersonId,
    source: body.source !== undefined ? body.source : current.source,
    pipeline: body.pipeline !== undefined ? body.pipeline : current.pipeline,
    notes: body.notes !== undefined ? body.notes : current.notes,
  });
}

async function setLeadStatus(id, status) {
  await getLead(id);
  await assertStatusChangeAllowed(id, status);
  if (!LEAD_STATUSES.includes(status)) {
    throw new AppError(`status must be one of: ${LEAD_STATUSES.join(", ")}`, 400);
  }
  return Lead.updateStatus(id, status);
}

async function assignSalesperson(id, salespersonId) {
  await getLead(id);
  if (salespersonId) {
    const user = await User.findById(salespersonId);
    if (!user) throw new AppError("Salesperson not found", 404);
  }
  return Lead.assignSalesperson(id, salespersonId || null);
}

async function addNote(leadId, noteText, userId) {
  const lead = await getLead(leadId);
  const text = String(noteText || "").trim();
  if (!text) throw new AppError("note is required", 400);
  if (!userId) throw new AppError("Authentication required", 401);

  const gate = await gateUiNote({
    dealershipId: lead.dealershipId,
    leadId,
    authorId: userId,
    noteText: text,
  });

  const id = `note_${randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO lead_notes (id, lead_id, user_id, note) VALUES (?, ?, ?, ?)`,
    [id, leadId, userId, text]
  );

  try {
    await auditSuccessfulTurn({
      dealershipId: lead.dealershipId,
      channel: "ui_note",
      text,
      authorId: userId,
      leadId,
      screen4Flagged: gate.flagForScreen4,
      modelOutput: { status: "note_saved", noteId: id },
    });
  } catch (err) {
    console.error("[INTEGRITY] lead note audit failed:", err.message);
  }

  const [rows] = await pool.query(
    `SELECT n.*, u.name AS author_name
     FROM lead_notes n
     LEFT JOIN users u ON u.id = n.user_id
     WHERE n.id = ?
     LIMIT 1`,
    [id]
  );

  return {
    id: rows[0].id,
    leadId: rows[0].lead_id,
    note: rows[0].note,
    authorId: rows[0].user_id,
    authorName: rows[0].author_name || null,
    createdAt: rows[0].created_at,
  };
}

async function listNotes(leadId) {
  await getLead(leadId);
  const [rows] = await pool.query(
    `SELECT n.*, u.name AS author_name
     FROM lead_notes n
     LEFT JOIN users u ON u.id = n.user_id
     WHERE n.lead_id = ?
     ORDER BY n.created_at DESC`,
    [leadId]
  );

  return {
    notes: rows.map((row) => ({
      id: row.id,
      leadId: row.lead_id,
      note: row.note,
      authorId: row.user_id,
      authorName: row.author_name || null,
      createdAt: row.created_at,
    })),
  };
}

module.exports = {
  listLeads,
  getLead,
  createLead,
  updateLead,
  setLeadStatus,
  assignSalesperson,
  addNote,
  listNotes,
};
