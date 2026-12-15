/**
 * B5 wiring helpers: firewall + Screen 4 flags + signed audit in a transaction.
 * Does not replace Brain / billing / HERE / Eyes — only gates and logs.
 */

const pool = require("../config/database");
const AppError = require("../utils/AppError");
const {
  Model31IntegrityMiddleware,
  TamperLogService,
} = require("../m31IntegrityLayer");

const tamperLog = new TamperLogService();

async function defaultScreen4Flag(conn, flagData) {
  await conn.execute(
    `INSERT INTO screen4_review_flags
       (dealership_id, lead_id, channel, message_text, toxicity_score,
        reason_code, author_id, scores_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NOW())`,
    [
      flagData.dealershipId,
      flagData.leadId || null,
      String(flagData.channel || "sms").slice(0, 32),
      flagData.text != null ? String(flagData.text).slice(0, 65000) : null,
      flagData.scores?.toxicity != null ? Number(flagData.scores.toxicity) : null,
      flagData.reason || null,
      flagData.authorId || null,
      JSON.stringify(flagData.scores || {}),
    ]
  );
}

const integrity = new Model31IntegrityMiddleware({
  modelVersion: "31.3.0",
  paramsHash: "production-v1",
  onScreen4Flag: defaultScreen4Flag,
});

/**
 * Run firewall. If blocked → signed audit + return blocked.
 * If toxic (non-blocking) → Screen 4 flag + return continue.
 * Always uses a short transaction.
 */
async function gateInboundEvent({
  dealershipId,
  channel = "sms",
  text,
  authorId = "buyer",
  leadId = null,
  correlationId = null,
  strictBlockToxicity = false,
} = {}) {
  if (!dealershipId) {
    return {
      blocked: false,
      flagForScreen4: false,
      reason: "MISSING_DEALERSHIP",
      scores: { manipulation: 0, toxicity: 0 },
    };
  }

  const verdict = integrity.inspect(text, { strictBlockToxicity });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (verdict.blocked) {
      const audit = await tamperLog.appendEntry(conn, {
        dealershipId,
        leadId,
        actorId: authorId,
        modelVersion: integrity.modelVersion,
        paramsHash: integrity.paramsHash,
        correlationId,
        action: "INTEGRITY_BLOCK",
        reasonCode: verdict.reason,
        authorized: false,
        inputSnapshot: { channel, text, authorId, leadId },
        outputSnapshot: {
          status: "BLOCKED_BY_INTEGRITY_LAYER",
          reason: verdict.reason,
          scores: verdict.scores,
        },
      });
      await conn.commit();
      return {
        blocked: true,
        flagForScreen4: false,
        reason: verdict.reason,
        scores: verdict.scores,
        audit,
      };
    }

    if (verdict.flagForScreen4) {
      await defaultScreen4Flag(conn, {
        dealershipId,
        leadId,
        authorId,
        channel,
        text,
        scores: verdict.scores,
        reason: verdict.reason,
      });
    }

    await conn.commit();
    return {
      blocked: false,
      flagForScreen4: Boolean(verdict.flagForScreen4),
      reason: verdict.reason,
      scores: verdict.scores,
    };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * After a successful Model 31 turn, append a signed audit row (transaction).
 */
async function auditSuccessfulTurn({
  dealershipId,
  channel = "sms",
  text,
  authorId = "buyer",
  leadId = null,
  correlationId = null,
  modelOutput = {},
  screen4Flagged = false,
  reasonCode = "PASSED",
} = {}) {
  if (!dealershipId) return null;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const audit = await tamperLog.appendEntry(conn, {
      dealershipId,
      leadId,
      actorId: authorId,
      modelVersion: integrity.modelVersion,
      paramsHash: integrity.paramsHash,
      correlationId,
      action: "INTEGRITY_TURN",
      reasonCode: screen4Flagged
        ? "TOXICITY_FLAGGED_FOR_SCREEN4_REVIEW"
        : reasonCode,
      authorized: true,
      inputSnapshot: {
        channel,
        noteText: text,
        authorId,
        leadId,
        screen4Flagged: Boolean(screen4Flagged),
      },
      outputSnapshot: modelOutput || {},
    });
    await conn.commit();
    return audit;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* ignore */
    }
    console.error("[INTEGRITY] auditSuccessfulTurn failed:", err.message);
    return null;
  } finally {
    conn.release();
  }
}

/**
 * UI notes: block prompt-injection with a clear error; toxic notes still save + flag.
 */
async function gateUiNote({
  dealershipId,
  leadId,
  authorId,
  noteText,
} = {}) {
  const gate = await gateInboundEvent({
    dealershipId,
    channel: "ui_note",
    text: noteText,
    authorId: authorId || "staff",
    leadId,
  });

  if (gate.blocked) {
    throw new AppError(
      "This note looks like a hacking / prompt-injection attempt and was blocked.",
      400,
      { reason: gate.reason, integrityBlocked: true }
    );
  }

  return gate;
}

async function verifyDealershipChain(dealershipId) {
  const conn = await pool.getConnection();
  try {
    return await tamperLog.verifyDealerChain(conn, dealershipId);
  } finally {
    conn.release();
  }
}

module.exports = {
  integrity,
  tamperLog,
  gateInboundEvent,
  auditSuccessfulTurn,
  gateUiNote,
  verifyDealershipChain,
  defaultScreen4Flag,
};
