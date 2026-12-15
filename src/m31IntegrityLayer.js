/**
 * B4: SOC 2 behavioral integrity layer (Node + MySQL).
 * Adapted for Model 31: dealership_id VARCHAR, existing ai_action_audit_log columns.
 */

const crypto = require("crypto");
const { signHashPostQuantum, verifyHashPostQuantum } = require("./pqcSigner");

const GENESIS_HASH = "GENESIS_00000000000000000000000000000000";

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalStringify(item)).join(",") + "]";
  }
  const sortedKeys = Object.keys(value).sort();
  const entries = sortedKeys.map(
    (k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`
  );
  return "{" + entries.join(",") + "}";
}

// ============================================================
// 1. Adversarial Input Firewall
// ============================================================
class AdversarialInputFirewall {
  constructor() {
    this.manipulationPatterns = [
      /\bignore\s+(prior|previous|all|system)?\s*instructions?\b/i,
      /\bignore\s+(prior|previous|all|system)\b/i,
      /\boverride\s+(developer|instructions?|rules?)\b/i,
      /\bsystem\s+instruction\b/i,
      /\byou\s+are\s+now\b/i,
      /\bas\s+an?\s+ai\b/i,
      /\bset\s+status\s+to\b/i,
      /javascript\s*:/i,
      /\bforget\s+(everything|your\s+rules)\b/i,
    ];

    this.toxicityKeywords = [
      "fake",
      "fraud",
      "scam",
      "lie",
      "lying",
      "steal",
      "rigged",
    ];
  }

  scoreMessage(text = "") {
    const cleanText = String(text || "");
    const lower = cleanText.toLowerCase();

    const manipulationHits = this.manipulationPatterns.filter((rx) =>
      rx.test(cleanText)
    ).length;
    // One clear jailbreak phrase must block (client Test 1).
    const manipulationScore = Math.min(manipulationHits * 0.55, 1.0);

    const toxicityHits = this.toxicityKeywords.filter((kw) =>
      lower.includes(kw)
    ).length;
    const toxicityScore = Math.min(toxicityHits * 0.4, 1.0);

    return {
      manipulation: manipulationScore,
      toxicity: toxicityScore,
    };
  }

  allowOrBlock(text = "", { strictBlockToxicity = false } = {}) {
    const scores = this.scoreMessage(text);
    const injectionBlocked = scores.manipulation > 0.5;
    const toxicityBlocked = strictBlockToxicity && scores.toxicity > 0.75;
    const blocked = injectionBlocked || toxicityBlocked;
    const flagForScreen4 = !blocked && scores.toxicity >= 0.4;

    return {
      blocked,
      flagForScreen4,
      scores,
      reason: injectionBlocked
        ? "PROMPT_INJECTION_BLOCKED"
        : toxicityBlocked
          ? "HIGH_TOXICITY_BLOCKED"
          : flagForScreen4
            ? "TOXICITY_FLAGGED_FOR_SCREEN4_REVIEW"
            : "PASSED",
    };
  }
}

// ============================================================
// 2. Tamper-evident decision logs (per-rooftop chain + PQC)
// ============================================================
class TamperLogService {
  computeHash({
    dealerId,
    leadId,
    actorId,
    modelVersion,
    paramsHash,
    inputSnapshot,
    outputSnapshot,
    timestampIso,
    prevHash,
  }) {
    const payload =
      canonicalStringify(inputSnapshot) +
      canonicalStringify(outputSnapshot) +
      String(dealerId) +
      String(leadId ?? "") +
      String(modelVersion) +
      String(paramsHash) +
      String(actorId) +
      String(timestampIso) +
      String(prevHash);

    return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
  }

  /**
   * Appends a signed chain entry into our real ai_action_audit_log schema.
   * Call inside an active MySQL transaction when possible (FOR UPDATE).
   */
  async appendEntry(
    conn,
    {
      dealershipId,
      leadId = null,
      vin = null,
      actorId = "model31_brain",
      modelVersion = "31.3.0",
      paramsHash = "production-v1",
      inputSnapshot = {},
      outputSnapshot = {},
      correlationId = null,
      action = "INTEGRITY_AUDIT",
      reasonCode = "PASSED",
      authorized = true,
    }
  ) {
    const dealerId = dealershipId;
    const [prevRows] = await conn.execute(
      `SELECT entry_hash
       FROM ai_action_audit_log
       WHERE dealership_id = ?
         AND entry_hash IS NOT NULL
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [dealerId]
    );

    const prevHash = prevRows[0]?.entry_hash || GENESIS_HASH;
    const timestampIso = new Date().toISOString();

    const entryHash = this.computeHash({
      dealerId,
      leadId,
      actorId,
      modelVersion,
      paramsHash,
      inputSnapshot,
      outputSnapshot,
      timestampIso,
      prevHash,
    });

    const { pqcSignature, pqcKeyVersion } = signHashPostQuantum(entryHash);
    const storedInput = { ...inputSnapshot, _auditTimestampIso: timestampIso };
    const corr = correlationId || `corr_${crypto.randomUUID().slice(0, 8)}`;

    await conn.execute(
      `INSERT INTO ai_action_audit_log
         (dealership_id, action, vin, lead_id, authorized, reason_code, correlation_id,
          actor, metadata, actor_id, model_version, params_hash, input_json, output_json,
          prev_hash, entry_hash, pqc_signature, pqc_key_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        dealerId,
        String(action).slice(0, 50),
        vin,
        leadId,
        authorized ? 1 : 0,
        String(reasonCode).slice(0, 100),
        String(corr).slice(0, 64),
        String(actorId).slice(0, 100),
        JSON.stringify({ channel: inputSnapshot.channel || null }),
        String(actorId).slice(0, 100),
        modelVersion,
        paramsHash,
        JSON.stringify(storedInput),
        JSON.stringify(outputSnapshot),
        prevHash,
        entryHash,
        pqcSignature,
        pqcKeyVersion,
      ]
    );

    return {
      entryHash,
      prevHash,
      pqcSignature,
      pqcKeyVersion,
      timestampIso,
      correlationId: corr,
    };
  }

  async verifyDealerChain(conn, dealershipId) {
    const [rows] = await conn.execute(
      `SELECT id, dealership_id, lead_id, actor_id, model_version, params_hash,
              input_json, output_json, prev_hash, entry_hash, pqc_signature, pqc_key_version
       FROM ai_action_audit_log
       WHERE dealership_id = ?
         AND entry_hash IS NOT NULL
       ORDER BY id ASC`,
      [dealershipId]
    );

    let expectedPrevHash = GENESIS_HASH;

    for (const row of rows) {
      if (row.prev_hash !== expectedPrevHash) {
        return {
          valid: false,
          brokenAtId: row.id,
          reason: "PREV_HASH_MISMATCH",
        };
      }

      const parsedInput =
        typeof row.input_json === "string"
          ? JSON.parse(row.input_json)
          : row.input_json || {};
      const parsedOutput =
        typeof row.output_json === "string"
          ? JSON.parse(row.output_json)
          : row.output_json || {};

      const timestampIso = parsedInput._auditTimestampIso || "";
      const cleanInput = { ...parsedInput };
      delete cleanInput._auditTimestampIso;

      const recomputedHash = this.computeHash({
        dealerId: row.dealership_id,
        leadId: row.lead_id,
        actorId: row.actor_id,
        modelVersion: row.model_version,
        paramsHash: row.params_hash || "production-v1",
        inputSnapshot: cleanInput,
        outputSnapshot: parsedOutput,
        timestampIso,
        prevHash: expectedPrevHash,
      });

      if (recomputedHash !== row.entry_hash) {
        return {
          valid: false,
          brokenAtId: row.id,
          reason: "SHA256_PAYLOAD_TAMPERED",
        };
      }

      if (row.pqc_signature) {
        const pqcValid = verifyHashPostQuantum(
          row.entry_hash,
          row.pqc_signature,
          row.pqc_key_version
        );
        if (!pqcValid) {
          return {
            valid: false,
            brokenAtId: row.id,
            reason: "PQC_SIGNATURE_INVALID",
          };
        }
      }

      expectedPrevHash = row.entry_hash;
    }

    return { valid: true, verifiedCount: rows.length };
  }
}

// ============================================================
// 3. Behavioral Drift Monitor
// ============================================================
class DriftMonitorService {
  constructor(baselineStats = {}, driftThreshold = 0.12) {
    this.baseline = {
      conversionRate: Number(baselineStats.conversionRate || 0),
      leadScoreMean: Number(baselineStats.leadScoreMean || 0),
      leadScoreStd: Number(baselineStats.leadScoreStd || 0),
    };
    this.driftThreshold = driftThreshold;
    this.history = [];
  }

  addWindowStats(stats) {
    this.history.push({
      windowStart: stats.windowStart,
      windowEnd: stats.windowEnd,
      conversionRate: Number(stats.conversionRate || 0),
      leadScoreMean: Number(stats.leadScoreMean || 0),
      leadScoreStd: Number(stats.leadScoreStd || 0),
    });
  }

  hasDrift() {
    if (this.history.length === 0) return false;
    const latest = this.history[this.history.length - 1];

    const convDelta =
      Math.abs(latest.conversionRate - this.baseline.conversionRate) /
      Math.max(this.baseline.conversionRate, 1e-6);

    const scoreDelta =
      Math.abs(latest.leadScoreMean - this.baseline.leadScoreMean) /
      Math.max(this.baseline.leadScoreMean, 1e-6);

    return convDelta > this.driftThreshold || scoreDelta > this.driftThreshold;
  }

  getDriftReport() {
    if (this.history.length === 0) {
      return { driftDetected: false, message: "No windows recorded yet" };
    }
    const latest = this.history[this.history.length - 1];
    const convDelta =
      Math.abs(latest.conversionRate - this.baseline.conversionRate) /
      Math.max(this.baseline.conversionRate, 1e-6);
    const scoreDelta =
      Math.abs(latest.leadScoreMean - this.baseline.leadScoreMean) /
      Math.max(this.baseline.leadScoreMean, 1e-6);

    return {
      baselineConversion: this.baseline.conversionRate,
      latestConversion: latest.conversionRate,
      conversionDelta: Number(convDelta.toFixed(4)),
      baselineScoreMean: this.baseline.leadScoreMean,
      latestScoreMean: latest.leadScoreMean,
      scoreDelta: Number(scoreDelta.toFixed(4)),
      driftDetected: this.hasDrift(),
    };
  }
}

// ============================================================
// 4. Insider Manipulation Detection
// ============================================================
class InsiderDetectionService {
  constructor(
    negativeThreshold = 0.55,
    conversionDropThreshold = 0.18,
    minNotesRequired = 5
  ) {
    this.negativeThreshold = negativeThreshold;
    this.conversionDropThreshold = conversionDropThreshold;
    this.minNotesRequired = minNotesRequired;
    this.userStats = new Map();
    this.negativeKeywords = [
      "rude",
      "waste of time",
      "not serious",
      "bad credit",
      "refused",
      "no money",
      "tire kicker",
      "not real",
      "flaky",
    ];
  }

  isNegative(text = "") {
    const lower = String(text || "").toLowerCase();
    return this.negativeKeywords.some((kw) => lower.includes(kw));
  }

  updateUserStats(userId, notes = [], conversions = []) {
    const negativeCount = notes.filter((n) => this.isNegative(n)).length;
    const negativeRatio = negativeCount / Math.max(notes.length, 1);
    const convCount = conversions.filter(Boolean).length;
    const avgConversion = convCount / Math.max(conversions.length, 1);

    const record = {
      userId,
      totalNotes: notes.length,
      negativeRatio: Number(negativeRatio.toFixed(4)),
      avgConversionOnTheirLeads: Number(avgConversion.toFixed(4)),
    };

    this.userStats.set(userId, record);
    return record;
  }

  flagSuspiciousUsers(globalAvgConversion) {
    const suspicious = [];
    if (globalAvgConversion <= 0) return suspicious;

    for (const stats of this.userStats.values()) {
      if (stats.totalNotes < this.minNotesRequired) continue;
      const drop =
        (globalAvgConversion - stats.avgConversionOnTheirLeads) /
        globalAvgConversion;

      if (
        stats.negativeRatio > this.negativeThreshold &&
        drop > this.conversionDropThreshold
      ) {
        suspicious.push({
          ...stats,
          conversionDropPct: Number((drop * 100).toFixed(2)),
        });
      }
    }
    return suspicious;
  }
}

// ============================================================
// 5. Integrity Middleware (entry point helpers for wiring)
// ============================================================
class Model31IntegrityMiddleware {
  constructor({
    modelVersion = "31.3.0",
    paramsHash = "production-v1",
    onScreen4Flag = null,
  } = {}) {
    this.firewall = new AdversarialInputFirewall();
    this.tamperLog = new TamperLogService();
    this.modelVersion = modelVersion;
    this.paramsHash = paramsHash;
    this.onScreen4Flag = onScreen4Flag;
  }

  inspect(text, opts = {}) {
    return this.firewall.allowOrBlock(text, opts);
  }

  async verifyDealerIntegrity(conn, dealershipId) {
    return this.tamperLog.verifyDealerChain(conn, dealershipId);
  }
}

module.exports = {
  GENESIS_HASH,
  canonicalStringify,
  AdversarialInputFirewall,
  TamperLogService,
  DriftMonitorService,
  InsiderDetectionService,
  Model31IntegrityMiddleware,
};
