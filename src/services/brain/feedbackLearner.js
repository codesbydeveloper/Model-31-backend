/**
 * STEP 10: Non-recursive 31-day running-tally statistical learner.
 * Increments conversion counters on signals/wins; recalibrates ADVOCATE weights
 * once every 31 days at ~3:00 AM (only after 30+ leads).
 */
const pool = require("../../config/database");

const BASE_WEIGHTS = {
  trade_in: 25.0,
  appointment: 35.0,
  financing: 30.0,
  otd_ask: 15.0,
};

const SIGNAL_NAMES = Object.keys(BASE_WEIGHTS);

const SIGNAL_PATTERNS = {
  trade_in: /\b(trade[\s-]?in|what\s+can\s+you\s+give\s+me\s+for|my\s+(car|truck|suv)\s+as\s+(a\s+)?trade)\b/i,
  appointment:
    /\b(appoint(ment)?|come\s+in|stop\s+by|visit\s+(the\s+)?(store|dealership)|schedule|book\s+(a\s+)?(time|appt)|see\s+you\s+(tomorrow|saturday|monday))\b/i,
  financing:
    /\b(financ(e|ing|ed)|apr|interest\s+rate|monthly\s+payment|loan|lease|credit\s+(score|app|approval)|down\s+payment)\b/i,
  otd_ask:
    /\b(otd|out[\s-]?the[\s-]?door|best\s+(price|number)|bottom\s+line|firm\s+(price|number|otd)|invoice|holdback|lowest\s+you\s+can\s+go)\b/i,
};

// "I don't have a trade-in" / "no trade-in" is the opposite of a trade-in signal.
const NEGATED_TRADE_IN_RE =
  /\b(?:no|don['’]?t\s+have|do\s+not\s+have|won['’]?t\s+have|without|not\s+(?:doing|bringing|trading))\s+(?:a\s+|any\s+|my\s+)?(?:\w+\s+)?trade[\s-]?(?:in)?s?\b/gi;

function withoutNegatedTradeIn(text) {
  return String(text || "").replace(NEGATED_TRADE_IN_RE, " ");
}

const THIRTY_ONE_DAYS_MS = 31 * 24 * 60 * 60 * 1000;
const MIN_LEADS_FOR_CALIBRATION = 30;
const MIN_SIGNAL_LEADS = 5;

function isKnownSignal(name) {
  return Boolean(BASE_WEIGHTS[String(name || "").trim()]);
}

/**
 * Detect Brian tally signals from free text / lead fields.
 */
function detectSignals({
  text = "",
  tradeIn = "",
  financing = "",
  status = "",
  buyerPath = "",
  appointmentBooked = false,
} = {}) {
  const corpus = withoutNegatedTradeIn(text);
  const found = new Set();

  for (const [name, pat] of Object.entries(SIGNAL_PATTERNS)) {
    if (pat.test(corpus)) found.add(name);
  }

  if (String(tradeIn || "").trim()) found.add("trade_in");
  if (String(financing || "").trim()) found.add("financing");

  const st = String(status || "").trim().toUpperCase();
  if (
    appointmentBooked ||
    st === "APPOINTMENT" ||
    st === "BOOKED" ||
    st === "SCHEDULED"
  ) {
    found.add("appointment");
  }

  if (String(buyerPath || "").trim().toUpperCase() === "ADVOCATE") {
    found.add("otd_ask");
  }

  return SIGNAL_NAMES.filter((name) => found.has(name));
}

async function getDealerWeights(dealershipId) {
  const weights = { ...BASE_WEIGHTS };
  if (!dealershipId) return weights;

  const [rows] = await pool.query(
    `SELECT signal_name, current_weight
     FROM model31_tally_stats
     WHERE dealership_id = ?`,
    [dealershipId]
  );
  for (const row of rows || []) {
    const name = String(row.signal_name || "").trim();
    if (!isKnownSignal(name)) continue;
    const value = Number(row.current_weight);
    if (Number.isFinite(value)) weights[name] = value;
  }
  return weights;
}

/**
 * Increment running tallies when a lead triggers signals or closes.
 * lead_count increments once per (dealer, lead, signal); win_count on isWin.
 */
async function recordSignalTally({
  dealershipId,
  leadId = null,
  signals = [],
  isWin = false,
} = {}) {
  if (!dealershipId) {
    return { recorded: false, reason: "missing_dealership", signals: [] };
  }

  const unique = [
    ...new Set(
      (Array.isArray(signals) ? signals : [])
        .map((s) => String(s || "").trim())
        .filter(isKnownSignal)
    ),
  ];
  if (!unique.length) {
    return { recorded: false, reason: "no_signals", signals: [] };
  }

  const touched = [];
  for (const sig of unique) {
    let leadInc = 0;
    let winInc = 0;

    if (leadId) {
      const [existingRows] = await pool.query(
        `SELECT is_win FROM model31_tally_lead_signals
         WHERE dealership_id = ? AND lead_id = ? AND signal_name = ?
         LIMIT 1`,
        [dealershipId, leadId, sig]
      );
      const existing = existingRows[0];
      if (!existing) {
        await pool.query(
          `INSERT INTO model31_tally_lead_signals
            (dealership_id, lead_id, signal_name, is_win)
           VALUES (?, ?, ?, ?)`,
          [dealershipId, leadId, sig, isWin ? 1 : 0]
        );
        leadInc = 1;
        winInc = isWin ? 1 : 0;
      } else if (isWin && !Number(existing.is_win)) {
        const [upd] = await pool.query(
          `UPDATE model31_tally_lead_signals
           SET is_win = 1
           WHERE dealership_id = ? AND lead_id = ? AND signal_name = ? AND is_win = 0`,
          [dealershipId, leadId, sig]
        );
        winInc = Number(upd.affectedRows) > 0 ? 1 : 0;
      }
    } else {
      leadInc = 1;
      winInc = isWin ? 1 : 0;
    }

    if (!leadInc && !winInc) continue;

    await pool.query(
      `INSERT INTO model31_tally_stats
        (dealership_id, signal_name, lead_count, win_count, current_weight)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         lead_count = lead_count + VALUES(lead_count),
         win_count = win_count + VALUES(win_count)`,
      [dealershipId, sig, leadInc, winInc, BASE_WEIGHTS[sig]]
    );
    touched.push({ signal: sig, leadInc, winInc });
  }

  return {
    recorded: touched.length > 0,
    signals: unique,
    touched,
    isWin: Boolean(isWin),
  };
}

/**
 * On Mark Sold / closed deal: detect signals and bump win tallies.
 */
async function recordSoldWinTallies({
  dealershipId,
  leadId = null,
  lead = null,
  text = "",
} = {}) {
  if (!dealershipId) {
    return { recorded: false, reason: "missing_dealership" };
  }

  let corpus = String(text || "");
  if (leadId && !corpus) {
    try {
      const [rows] = await pool.query(
        `SELECT message FROM conversation_messages
         WHERE lead_id = ? AND sender_type = 'CUSTOMER'
         ORDER BY created_at DESC
         LIMIT 20`,
        [leadId]
      );
      corpus = (rows || []).map((r) => r.message || "").join(" ");
    } catch {
      /* optional */
    }
  }

  const signals = detectSignals({
    text: corpus,
    tradeIn: lead?.tradeIn || lead?.trade_in || "",
    financing: lead?.financing || "",
    status: lead?.status || "",
    buyerPath: lead?.buyerTier || lead?.buyerPath || lead?.buyer_path || "",
    appointmentBooked: Boolean(lead?.appointmentBooked),
  });

  // Bare sold with no matched signal still needs a tally bump for the check —
  // use otd_ask as the weakest ADVOCATE-adjacent default.
  const effective = signals.length ? signals : ["otd_ask"];

  return recordSignalTally({
    dealershipId,
    leadId,
    signals: effective,
    isWin: true,
  });
}

async function getLastCalibrationAt() {
  const [rows] = await pool.query(
    `SELECT last_calibration_at FROM model31_tally_meta WHERE id = 1 LIMIT 1`
  );
  return rows[0]?.last_calibration_at || null;
}

async function setLastCalibrationAt(when = new Date()) {
  await pool.query(
    `INSERT INTO model31_tally_meta (id, last_calibration_at)
     VALUES (1, ?)
     ON DUPLICATE KEY UPDATE last_calibration_at = VALUES(last_calibration_at)`,
    [when]
  );
}

/**
 * Cron: once every 31 days ~3:00 AM — recalibrate weights (min 30 leads).
 */
async function run31DayTallyCalibration({ force = false, now = new Date() } = {}) {
  if (!force) {
    const hour = now.getHours();
    if (hour !== 3) {
      return { ran: false, reason: "not_3am" };
    }
    const last = await getLastCalibrationAt();
    if (last) {
      const lastMs = last instanceof Date ? last.getTime() : new Date(last).getTime();
      if (Number.isFinite(lastMs) && now.getTime() - lastMs < THIRTY_ONE_DAYS_MS) {
        return { ran: false, reason: "within_31_days" };
      }
    }
  }

  const [rows] = await pool.query(
    `SELECT dealership_id, signal_name, lead_count, win_count
     FROM model31_tally_stats`
  );

  const byDealer = {};
  for (const row of rows || []) {
    const id = row.dealership_id;
    (byDealer[id] ||= []).push(row);
  }

  let dealersAdjusted = 0;
  let signalsAdjusted = 0;
  let dealersSkipped = 0;

  for (const [dealershipId, stats] of Object.entries(byDealer)) {
    const totalLeads = stats.reduce((sum, r) => sum + (Number(r.lead_count) || 0), 0);
    const totalWins = stats.reduce((sum, r) => sum + (Number(r.win_count) || 0), 0);
    if (totalLeads < MIN_LEADS_FOR_CALIBRATION) {
      dealersSkipped += 1;
      continue;
    }

    const baselineRate = Math.max(totalWins / Math.max(totalLeads, 1), 0.01);
    let touched = false;

    for (const row of stats) {
      const name = String(row.signal_name || "").trim();
      const baseW = BASE_WEIGHTS[name];
      const leadCount = Number(row.lead_count) || 0;
      if (!baseW || leadCount < MIN_SIGNAL_LEADS) continue;

      const winCount = Number(row.win_count) || 0;
      const sigRate = winCount / leadCount;
      const lift = Math.max(sigRate / baselineRate, 0.1);
      const nextWeight = Number(
        Math.max(5.0, Math.min(50.0, baseW * (1 + 0.3 * Math.log(lift)))).toFixed(2)
      );

      await pool.query(
        `UPDATE model31_tally_stats
         SET current_weight = ?,
             lead_count = FLOOR(lead_count * 0.5),
             win_count = FLOOR(win_count * 0.5),
             updated_at = NOW()
         WHERE dealership_id = ? AND signal_name = ?`,
        [nextWeight, dealershipId, name]
      );
      signalsAdjusted += 1;
      touched = true;
    }

    if (touched) dealersAdjusted += 1;
  }

  await setLastCalibrationAt(now);

  return {
    ran: true,
    dealersAdjusted,
    signalsAdjusted,
    dealersSkipped,
    dealerCount: Object.keys(byDealer).length,
  };
}

/**
 * Hourly job tick — Brian schedule: every 31 days at 3:00 AM.
 */
async function runTallyCalibrationTick(now = new Date()) {
  return run31DayTallyCalibration({ force: false, now });
}

async function getDealerTallyStats(dealershipId) {
  if (!dealershipId) return [];
  const [rows] = await pool.query(
    `SELECT dealership_id, signal_name, lead_count, win_count, current_weight, updated_at
     FROM model31_tally_stats
     WHERE dealership_id = ?
     ORDER BY signal_name ASC`,
    [dealershipId]
  );
  return (rows || []).map((row) => ({
    dealershipId: row.dealership_id,
    signalName: row.signal_name,
    leadCount: Number(row.lead_count) || 0,
    winCount: Number(row.win_count) || 0,
    currentWeight: Number(row.current_weight) || BASE_WEIGHTS[row.signal_name] || 0,
    updatedAt: row.updated_at,
  }));
}

module.exports = {
  BASE_WEIGHTS,
  SIGNAL_NAMES,
  SIGNAL_PATTERNS,
  detectSignals,
  withoutNegatedTradeIn,
  getDealerWeights,
  recordSignalTally,
  recordSoldWinTallies,
  run31DayTallyCalibration,
  runTallyCalibrationTick,
  getDealerTallyStats,
};
