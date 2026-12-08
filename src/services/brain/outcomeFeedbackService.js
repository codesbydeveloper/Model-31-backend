/**
 * STEP 2/3: outcome feedback logging (sold / appointment / buyer type / stage+tactics).
 * MySQL — no Redis.
 */
const { randomUUID } = require("crypto");
const pool = require("../../config/database");
const { normalizeBuyerPath } = require("./buyerClassifier");

async function recordOutcome({
  dealershipId,
  leadId = null,
  buyerPath = "REGULAR",
  sold = false,
  appointmentBooked = false,
  appointmentKept = false,
  stage = null,
  activeTactics = null,
  notes = "",
} = {}) {
  if (!dealershipId) {
    return { recorded: false, reason: "missing_dealership" };
  }

  const id = `out_${randomUUID().slice(0, 12)}`;
  const path = normalizeBuyerPath(buyerPath);
  const tacticsJson =
    activeTactics == null
      ? null
      : JSON.stringify(Array.isArray(activeTactics) ? activeTactics : [activeTactics]);

  await pool.query(
    `INSERT INTO model31_outcome_log
      (id, dealership_id, lead_id, buyer_path, stage, active_tactics,
       sold, appointment_booked, appointment_kept, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      dealershipId,
      leadId || null,
      path,
      stage ? String(stage).slice(0, 40) : null,
      tacticsJson,
      sold ? 1 : 0,
      appointmentBooked ? 1 : 0,
      appointmentKept ? 1 : 0,
      String(notes || "").slice(0, 500) || null,
    ]
  );

  return {
    recorded: true,
    id,
    buyerPath: path,
    stage: stage || null,
    activeTactics: activeTactics || null,
    sold: Boolean(sold),
    appointmentBooked: Boolean(appointmentBooked),
    appointmentKept: Boolean(appointmentKept),
  };
}

async function recordTurnOutcome({
  dealershipId,
  leadId,
  buyerPath,
  stage,
  activeTactics,
  notes = "outbound_turn",
}) {
  return recordOutcome({
    dealershipId,
    leadId,
    buyerPath,
    stage,
    activeTactics,
    notes,
  });
}

async function recordSoldOutcome({ dealershipId, leadId, buyerPath, notes = "sold" }) {
  return recordOutcome({
    dealershipId,
    leadId,
    buyerPath,
    sold: true,
    notes,
  });
}

async function recordAppointmentOutcome({
  dealershipId,
  leadId,
  buyerPath,
  notes = "appointment_booked",
}) {
  const result = await recordOutcome({
    dealershipId,
    leadId,
    buyerPath,
    appointmentBooked: true,
    notes,
  });
  // STEP 10: appointment signal tally (win counted later on Mark Sold)
  try {
    const { recordSignalTally } = require("./feedbackLearner");
    await recordSignalTally({
      dealershipId,
      leadId,
      signals: ["appointment"],
      isWin: false,
    });
  } catch (err) {
    console.error("[BRAIN] appointment tally failed:", err.message);
  }
  return result;
}

module.exports = {
  recordOutcome,
  recordTurnOutcome,
  recordSoldOutcome,
  recordAppointmentOutcome,
};
