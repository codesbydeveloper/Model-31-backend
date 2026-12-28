/**
 * Super Admin Self-Learning endpoints:
 * - Flagged Calls (flagged_call_reviews): list + mark reviewed
 * - Golden Examples (golden_conversation_examples): list + approve + delete + run-now
 */
const pool = require("../config/database");
const {
  getLastCalibrationRunAt,
  invalidateDealerVoiceCache,
  run31DayVoiceCalibration,
} = require("./brain/voice31DayLearner");
const {
  GLOBAL_DEALER_NAME,
  isGlobalDealer,
  decodeIntent,
  exampleLanguage,
  addGlobalExample,
} = require("./brain/globalGoldenExamples");

function parseBoolFilter(val) {
  if (val === undefined || val === null || val === "" || val === "all") return null;
  const s = String(val).trim().toLowerCase();
  if (s === "1" || s === "true") return 1;
  if (s === "0" || s === "false") return 0;
  return null;
}

function parsePagination(query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  return { page, limit, offset: (page - 1) * limit };
}

async function listFlaggedCalls(query = {}) {
  const { page, limit, offset } = parsePagination(query);
  const where = [];
  const params = [];

  if (query.dealershipId && query.dealershipId !== "all") {
    where.push("f.dealership_id = ?");
    params.push(String(query.dealershipId).trim());
  }
  if (query.channel && query.channel !== "all") {
    where.push("f.channel = ?");
    params.push(String(query.channel).trim().toLowerCase());
  }
  const reviewed = parseBoolFilter(query.reviewed);
  if (reviewed !== null) {
    where.push("f.reviewed = ?");
    params.push(reviewed);
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM flagged_call_reviews f ${whereSql}`,
    params
  );
  const [rows] = await pool.query(
    `SELECT f.id, f.dealership_id, d.name AS dealership_name, f.lead_id,
            f.channel, f.failure_reason, f.transcript_snippet, f.reviewed, f.created_at
     FROM flagged_call_reviews f
     LEFT JOIN dealerships d ON d.id = f.dealership_id
     ${whereSql}
     ORDER BY f.reviewed ASC, f.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const items = (rows || []).map((r) => ({
    id: r.id,
    dealershipId: r.dealership_id,
    dealershipName: r.dealership_name || r.dealership_id,
    leadId: r.lead_id,
    channel: r.channel,
    failureReason: r.failure_reason,
    transcriptSnippet: r.transcript_snippet,
    reviewed: Boolean(r.reviewed),
    createdAt: r.created_at,
  }));

  return {
    items,
    flaggedCalls: items,
    total: Number(countRow?.total || 0),
    page,
    limit,
  };
}

async function markFlaggedCallReviewed(id, reviewed = true) {
  const numId = Number(id);
  if (!Number.isFinite(numId) || numId <= 0) {
    const err = new Error("Invalid flagged call id");
    err.status = 400;
    throw err;
  }
  const flag = reviewed ? 1 : 0;
  const [res] = await pool.query(
    `UPDATE flagged_call_reviews SET reviewed = ? WHERE id = ?`,
    [flag, numId]
  );
  if (!res.affectedRows) {
    const err = new Error("Flagged call not found");
    err.status = 404;
    throw err;
  }
  return { ok: true, id: numId, reviewed: Boolean(flag) };
}

async function listGoldenExamples(query = {}) {
  const { page, limit, offset } = parsePagination(query);
  const where = [];
  const params = [];

  if (query.dealershipId && query.dealershipId !== "all") {
    where.push("g.dealership_id = ?");
    params.push(String(query.dealershipId).trim());
  }
  if (query.channel && query.channel !== "all") {
    where.push("g.channel = ?");
    params.push(String(query.channel).trim().toLowerCase());
  }
  const approved = parseBoolFilter(query.approved);
  if (approved !== null) {
    where.push("g.approved = ?");
    params.push(approved);
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM golden_conversation_examples g ${whereSql}`,
    params
  );
  const [rows] = await pool.query(
    `SELECT g.id, g.dealership_id, d.name AS dealership_name, g.lead_id,
            g.channel, g.intent_tag, g.snippet_text, g.quality_score,
            g.verified_sold, g.approved, g.created_at
     FROM golden_conversation_examples g
     LEFT JOIN dealerships d ON d.id = g.dealership_id
     ${whereSql}
     ORDER BY g.approved ASC, g.verified_sold DESC, g.quality_score DESC, g.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const examples = (rows || []).map((r) => ({
    id: r.id,
    dealershipId: r.dealership_id,
    dealershipName: isGlobalDealer(r.dealership_id) ? GLOBAL_DEALER_NAME : r.dealership_name || r.dealership_id,
    isGlobal: isGlobalDealer(r.dealership_id),
    language: exampleLanguage(r),
    leadId: r.lead_id,
    channel: r.channel,
    intentTag: decodeIntent(r.intent_tag).intent,
    snippetText: r.snippet_text,
    qualityScore: r.quality_score,
    verifiedSold: Number(r.verified_sold || 0),
    approved: Number(r.approved || 0),
    createdAt: r.created_at,
  }));

  const lastRunAt = await getLastCalibrationRunAt();
  return {
    lastRunAt,
    examples,
    items: examples,
    total: Number(countRow?.total || 0),
    page,
    limit,
  };
}

async function setGoldenExampleApproved(id, approved = true) {
  const numId = Number(id);
  if (!Number.isFinite(numId) || numId <= 0) {
    const err = new Error("Invalid golden example id");
    err.status = 400;
    throw err;
  }
  const [rows] = await pool.query(
    `SELECT dealership_id FROM golden_conversation_examples WHERE id = ? LIMIT 1`,
    [numId]
  );
  if (!rows || !rows.length) {
    const err = new Error("Golden example not found");
    err.status = 404;
    throw err;
  }
  const flag = approved ? 1 : 0;
  await pool.query(
    `UPDATE golden_conversation_examples SET approved = ? WHERE id = ?`,
    [flag, numId]
  );
  invalidateDealerVoiceCache(rows[0].dealership_id);
  return { ok: true, id: numId, approved: flag };
}

async function deleteGoldenExample(id) {
  const numId = Number(id);
  if (!Number.isFinite(numId) || numId <= 0) {
    const err = new Error("Invalid golden example id");
    err.status = 400;
    throw err;
  }
  const [rows] = await pool.query(
    `SELECT dealership_id FROM golden_conversation_examples WHERE id = ? LIMIT 1`,
    [numId]
  );
  if (!rows || !rows.length) {
    const err = new Error("Golden example not found");
    err.status = 404;
    throw err;
  }
  await pool.query(`DELETE FROM golden_conversation_examples WHERE id = ?`, [numId]);
  invalidateDealerVoiceCache(rows[0].dealership_id);
  return { ok: true, id: numId };
}

/** Add a shared example, either from a new snippet or copied from an existing dealer's example. */
async function createGlobalExample(body = {}) {
  if (body.sourceId) {
    const [rows] = await pool.query(
      `SELECT g.channel, g.intent_tag, g.snippet_text, g.quality_score, d.name AS dealer_name, l.customer_name
       FROM golden_conversation_examples g
       LEFT JOIN dealerships d ON d.id = g.dealership_id
       LEFT JOIN leads l ON l.id = g.lead_id
       WHERE g.id = ? LIMIT 1`,
      [Number(body.sourceId)]
    );
    const src = rows[0];
    if (!src) {
      const err = new Error("Golden example not found");
      err.status = 404;
      throw err;
    }
    return addGlobalExample({
      channel: src.channel,
      language: body.language || exampleLanguage(src),
      intent: decodeIntent(src.intent_tag).intent,
      snippet: src.snippet_text,
      qualityScore: src.quality_score,
      names: [src.customer_name],
      dealerNames: [src.dealer_name],
    });
  }
  return addGlobalExample({
    channel: body.channel,
    language: body.language,
    intent: body.intentTag || "general",
    snippet: body.snippetText,
    qualityScore: body.qualityScore,
  });
}

async function runVoiceLearningNow({ dealershipId = null } = {}) {
  const result = await run31DayVoiceCalibration({
    force: true,
    dealershipId: dealershipId ? String(dealershipId).trim() : null,
  });
  return { ok: true, ...result };
}

module.exports = {
  listFlaggedCalls,
  markFlaggedCallReviewed,
  listGoldenExamples,
  setGoldenExampleApproved,
  deleteGoldenExample,
  createGlobalExample,
  runVoiceLearningNow,
};
