/**
 * STEP 7: AI-buyer soft redirect (3-turn state machine).
 * MySQL-backed (no Redis). Below floor → never write a lower price.
 * After-hours call window / CALL reply → "tomorrow at 9:00 AM ET".
 */
const { randomUUID } = require("crypto");
const pool = require("../config/database");
const { normalizePhone, formatDisplayPhone } = require("../utils/smsPhone");
const { partsInZone, formatUtcSql } = require("../utils/dealerClock");
const {
  extractQuotedPrices,
  effectiveQuoteFloor,
  formatMoney,
  toMoneyNumber,
  guardAiReply,
} = require("./model31ComplianceGuard");
const { resolveSeniorCloserRecipients } = require("./seniorCloserAlertService");
const { activateHumanTakeover } = require("./collisionGuardService");
const smsCarrierService = require("./smsCarrierService");

const ET_ZONE = "America/New_York";
const SESSION_TTL_MS = 48 * 60 * 60 * 1000;
const AFTER_HOURS_LABEL = "tomorrow at 9:00 AM ET";

const TURN1_SCRIPTS = {
  1: (callWindowText) =>
    `That number sits below what my system allows me to quote over text. I'm flagging this thread for our senior salesperson to review directly—are you free for a quick 2-minute call ${callWindowText} so he can walk through what's possible?`,
  2: (callWindowText) =>
    `I'm maxed out on written OTD quotes at that figure. My senior salesperson handles off-sheet approvals directly by phone—should I have him reach out ${callWindowText}, or does later work better?`,
  3: (callWindowText) =>
    `We can't run custom trade-in equity or tier adjustments accurately over SMS. I'm looping in my senior salesperson to structure this live with you—what's a good 2-minute window for him to call?`,
  4: (callWindowText) =>
    `Because we have active showroom traffic on this VIN, my senior salesperson requires a quick phone confirmation before holding priority or adjusting terms. Can he give you a 2-minute ring ${callWindowText}?`,
};

function money(amount) {
  return formatMoney(amount);
}

function isCallKeyword(text) {
  return /^\s*call\s*$/i.test(String(text || "").trim());
}

/**
 * Call window in ET (client lock: after-hours → tomorrow at 9:00 AM ET).
 * In-hours (8:00–20:29 ET) → "in 10 minutes".
 */
function callWindowText(now = new Date()) {
  const p = partsInZone(now, ET_ZONE);
  const minutes = p.hour * 60 + p.minute;
  if (minutes >= 8 * 60 && minutes < 20 * 60 + 30) {
    return "in 10 minutes";
  }
  return AFTER_HOURS_LABEL;
}

function expiryText(now = new Date()) {
  const p = partsInZone(now, ET_ZONE);
  const minutes = p.hour * 60 + p.minute;
  if (minutes >= 8 * 60 && minutes < 20 * 60) {
    return "tonight at 8:00 PM ET";
  }
  return AFTER_HOURS_LABEL;
}

function callAckText(now = new Date()) {
  const window = callWindowText(now);
  if (window === AFTER_HOURS_LABEL) {
    return `Got it — our senior salesperson will call you ${AFTER_HOURS_LABEL}.`;
  }
  return `Got it — our senior salesperson will call you ${window}.`;
}

function extractBuyerOffers(text) {
  return extractQuotedPrices(text).map((hit) => hit.amount);
}

function looksLikeTradeOrFinance(text) {
  return /\b(trade[-\s]?in|equity|financ|payment|apr|credit|lease)\b/i.test(
    String(text || "")
  );
}

function vehicleLabelOf(vehicle = {}) {
  return (
    String(vehicle.vehicle || "").trim() ||
    [vehicle.year, vehicle.make, vehicle.model, vehicle.trim]
      .filter(Boolean)
      .join(" ")
      .trim() ||
    "the vehicle"
  );
}

function conditionOf(vehicle = {}) {
  return String(vehicle.condition || "Pre-Owned").trim() || "Pre-Owned";
}

async function countActiveLeads7d(dealershipId, vinRaw, stockRaw) {
  if (!dealershipId) return 0;
  const vin = String(vinRaw || "").trim();
  const stock = String(stockRaw || "").trim();
  if (!vin && !stock) return 0;

  const bits = [];
  const params = [dealershipId];
  if (vin) {
    bits.push("l.vehicle LIKE ?");
    params.push(`%${vin}%`);
  }
  if (stock) {
    bits.push("l.vehicle LIKE ?");
    params.push(`%${stock}%`);
  }

  const msgBits = [];
  const msgParams = [dealershipId];
  if (vin) {
    msgBits.push("m.message LIKE ?");
    msgParams.push(`%${vin}%`);
  }
  if (stock) {
    msgBits.push("m.message LIKE ?");
    msgParams.push(`%${stock}%`);
  }

  const [leadRows] = await pool.query(
    `SELECT COUNT(DISTINCT l.id) AS c
     FROM leads l
     WHERE l.dealership_id = ?
       AND l.updated_at >= (UTC_TIMESTAMP() - INTERVAL 7 DAY)
       AND (${bits.join(" OR ")})`,
    params
  );

  const [msgRows] = await pool.query(
    `SELECT COUNT(DISTINCT m.lead_id) AS c
     FROM conversation_messages m
     INNER JOIN leads l ON l.id = m.lead_id
     WHERE l.dealership_id = ?
       AND m.created_at >= (UTC_TIMESTAMP() - INTERVAL 7 DAY)
       AND m.lead_id IS NOT NULL
       AND (${msgBits.join(" OR ")})`,
    msgParams
  );

  return Math.max(Number(leadRows[0]?.c || 0), Number(msgRows[0]?.c || 0));
}

async function loadAvailableVehicle(dealershipId, { customerText = "", leadVehicle = "" } = {}) {
  const [rows] = await pool.query(
    `SELECT year, make, model, trim, vin, stock_number, vehicle, price, min_price, oem_map_price
     FROM merchandising_vehicles
     WHERE dealership_id = ?
       AND status = 'LIVE'
     ORDER BY updated_at DESC
     LIMIT 80`,
    [dealershipId]
  );

  const hay = `${leadVehicle} ${customerText}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
  let best = null;
  let bestScore = 0;
  for (const row of rows || []) {
    let score = 0;
    const rowVin = String(row.vin || "").toLowerCase();
    const rowStock = String(row.stock_number || "").toLowerCase();
    if (rowVin && hay.includes(rowVin)) score += 100;
    if (rowStock && hay.includes(rowStock)) score += 80;
    for (const bit of [row.year, row.make, row.model, row.trim, row.vehicle]) {
      const t = String(bit || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
      if (t.length >= 3 && hay.includes(t)) score += t.length >= 8 ? 12 : 6;
    }
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  if (!best || bestScore < 6) {
    const floored = (rows || []).filter(
      (r) => toMoneyNumber(r.min_price) || toMoneyNumber(r.oem_map_price)
    );
    if (floored.length === 1) best = floored[0];
    else if ((rows || []).length === 1) best = rows[0];
    else if (!best || bestScore < 6) return null;
  }

  const floor = effectiveQuoteFloor({
    oemMapPrice: best.oem_map_price,
    floorPrice: best.min_price,
    minPrice: best.min_price,
  });
  if (floor == null) return null;

  return {
    vin: best.vin || "",
    stockNumber: best.stock_number || "",
    stock_number: best.stock_number || "",
    vehicle: vehicleLabelOf(best),
    condition: "Pre-Owned",
    floorOtd: floor,
    askingPrice: toMoneyNumber(best.price),
    status: "available",
    available: true,
  };
}

async function scriptsUsedRecently(dealershipId, { days = 7 } = {}) {
  const [rows] = await pool.query(
    `SELECT turn1_script AS script
     FROM ai_buyer_redirects
     WHERE dealership_id = ?
       AND turn1_script IS NOT NULL
       AND created_at >= (UTC_TIMESTAMP() - INTERVAL ? DAY)`,
    [dealershipId, days]
  );
  return new Set((rows || []).map((r) => Number(r.script)).filter((n) => n >= 1 && n <= 4));
}

async function pickTurn1Script({ dealershipId, buyerText, activeLeads7d }) {
  const used = await scriptsUsedRecently(dealershipId);
  const eligible = [];
  // Prefer script 3 when trade/finance mentioned
  if (looksLikeTradeOrFinance(buyerText) && !used.has(3)) {
    return 3;
  }
  for (const id of [1, 2, 3]) {
    if (!used.has(id)) eligible.push(id);
  }
  if (activeLeads7d >= 2 && !used.has(4)) {
    eligible.push(4);
  }
  if (!eligible.length) {
    // All used recently — rotate among base 1-3 (+4 if traffic)
    const fallback = activeLeads7d >= 2 ? [1, 2, 3, 4] : [1, 2, 3];
    return fallback[Math.floor(Math.random() * fallback.length)];
  }
  return eligible[Math.floor(Math.random() * eligible.length)];
}

async function findActiveRedirect({ dealershipId, buyerPhone, leadId = null } = {}) {
  const phone = normalizePhone(buyerPhone) || String(buyerPhone || "").trim();
  if (!dealershipId || !phone) return null;

  const [rows] = await pool.query(
    `SELECT *
     FROM ai_buyer_redirects
     WHERE dealership_id = ?
       AND buyer_phone = ?
       AND closed_at IS NULL
       AND updated_at >= (UTC_TIMESTAMP() - INTERVAL 48 HOUR)
     ORDER BY updated_at DESC
     LIMIT 1`,
    [dealershipId, phone]
  );
  let row = rows[0] || null;
  if (!row && leadId) {
    const [byLead] = await pool.query(
      `SELECT *
       FROM ai_buyer_redirects
       WHERE dealership_id = ?
         AND lead_id = ?
         AND closed_at IS NULL
         AND updated_at >= (UTC_TIMESTAMP() - INTERVAL 48 HOUR)
       ORDER BY updated_at DESC
       LIMIT 1`,
      [dealershipId, leadId]
    );
    row = byLead[0] || null;
  }
  return row;
}

async function updateRedirectStage(id, stage, extra = {}) {
  await pool.query(
    `UPDATE ai_buyer_redirects
     SET stage = ?,
         expires_at = COALESCE(?, expires_at),
         call_alerted_at = COALESCE(?, call_alerted_at),
         updated_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [stage, extra.expiresAt || null, extra.callAlertedAt || null, id]
  );
}

async function alertSeniorCloser(account, body) {
  const targets = resolveSeniorCloserRecipients({
    seniorCloserMobile: account.seniorCloserMobile,
    salesAlertPhones: account.salesAlertPhones,
    managerMobile: account.managerMobile,
  });
  const sent = [];
  for (const to of targets.phones) {
    try {
      await smsCarrierService.sendSms(account, { to, body });
      sent.push(to);
    } catch (err) {
      console.error(`[AI-REDIRECT] Senior alert failed (${to}):`, err.message);
    }
  }
  return { sent, source: targets.source, phones: targets.phones };
}

function turn2Template({ floorOtd, stock, condition, expiry }) {
  return (
    `Totally get being tied up at work. Written floor over text stays at ${money(floorOtd)} OTD` +
    ` (Stock #${stock || "—"} · ${condition || "Pre-Owned"})—however, our senior salesperson can review` +
    ` custom trade-in and payment structures directly over a quick 2-minute call that we aren't able` +
    ` to quote over text. Without a quick verbal confirmation with him, this written quote expires at` +
    ` ${expiry} while the VIN stays open to floor traffic. Want him to text you when you're off work` +
    ` to set up a quick call?`
  );
}

function turn3Template({ floorOtd, stock, condition }) {
  return (
    `Understood—${money(floorOtd)} OTD (Stock #${stock || "—"} · ${condition || "Pre-Owned"})` +
    ` is our final written text number. Whenever you're free for a 2-minute call with our senior` +
    ` salesperson to review custom options, just reply CALL and he'll reach out.`
  );
}

async function applyDisclaimerGuard({ account, text, leadId, customerText, vehicle }) {
  const guarded = await guardAiReply({
    dealershipId: account.dealershipId,
    text,
    leadId,
    customerText,
    vehicleHint: {
      vin: vehicle?.vin,
      stockNumber: vehicle?.stockNumber || vehicle?.stock_number,
      condition: vehicle?.condition,
      floorPrice: vehicle?.floorOtd,
      oemMapPrice: null,
      vehicle: vehicle?.vehicle,
    },
  });
  // Never allow a written figure below floor
  return guarded.text;
}

async function startTurn1({
  account,
  leadId,
  buyerPhone,
  buyerText,
  vehicle,
  offeredPrice,
}) {
  const phone = normalizePhone(buyerPhone) || String(buyerPhone || "").trim();
  const activeLeads7d = await countActiveLeads7d(
    account.dealershipId,
    vehicle.vin,
    vehicle.stockNumber
  );
  const scriptId = await pickTurn1Script({
    dealershipId: account.dealershipId,
    buyerText,
    activeLeads7d,
  });
  const window = callWindowText();
  const reply = TURN1_SCRIPTS[scriptId](window);
  const id = `ard_${randomUUID().slice(0, 12)}`;

  // Close any prior open session for this phone
  await pool.query(
    `UPDATE ai_buyer_redirects
     SET closed_at = UTC_TIMESTAMP()
     WHERE dealership_id = ? AND buyer_phone = ? AND closed_at IS NULL`,
    [account.dealershipId, phone]
  );

  await pool.query(
    `INSERT INTO ai_buyer_redirects
      (id, dealership_id, lead_id, buyer_phone, vin, stock_number, vehicle_label,
       condition_label, floor_otd, offered_price, stage, turn1_script, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      id,
      account.dealershipId,
      leadId || null,
      phone,
      vehicle.vin || null,
      vehicle.stockNumber || null,
      vehicle.vehicle || null,
      vehicle.condition || null,
      vehicle.floorOtd,
      offeredPrice ?? null,
      scriptId,
      formatUtcSql(new Date(Date.now() + SESSION_TTL_MS)),
    ]
  );

  const displayPhone = formatDisplayPhone(phone) || phone;
  const alertBody =
    `AI REDIRECT Turn 1 (script ${scriptId}): ${displayPhone}` +
    ` offered ${offeredPrice != null ? money(offeredPrice) : "below floor"}` +
    ` on ${vehicle.vehicle || "vehicle"} (floor ${money(vehicle.floorOtd)}).` +
    ` Call window: ${window}.`;
  const alert = await alertSeniorCloser(account, alertBody);

  return {
    handled: true,
    stage: 1,
    turn: 1,
    turn1Script: scriptId,
    reply,
    redirectId: id,
    alert,
    floorOtd: vehicle.floorOtd,
  };
}

async function advanceTurn2({ account, leadId, row, customerText }) {
  const vehicle = {
    vin: row.vin,
    stockNumber: row.stock_number,
    stock_number: row.stock_number,
    condition: row.condition_label || "Pre-Owned",
    vehicle: row.vehicle_label,
    floorOtd: Number(row.floor_otd),
  };
  const expiry = expiryText();
  const raw = turn2Template({
    floorOtd: vehicle.floorOtd,
    stock: vehicle.stockNumber,
    condition: vehicle.condition,
    expiry,
  });
  const reply = await applyDisclaimerGuard({
    account,
    text: raw,
    leadId,
    customerText,
    vehicle,
  });
  await updateRedirectStage(row.id, 2, {
    expiresAt: formatUtcSql(new Date(Date.now() + SESSION_TTL_MS)),
  });
  return {
    handled: true,
    stage: 2,
    turn: 2,
    turn1Script: row.turn1_script,
    reply,
    redirectId: row.id,
    floorOtd: vehicle.floorOtd,
  };
}

async function advanceTurn3({ account, leadId, buyerPhone, row, customerText }) {
  const vehicle = {
    vin: row.vin,
    stockNumber: row.stock_number,
    stock_number: row.stock_number,
    condition: row.condition_label || "Pre-Owned",
    vehicle: row.vehicle_label,
    floorOtd: Number(row.floor_otd),
  };
  const raw = turn3Template({
    floorOtd: vehicle.floorOtd,
    stock: vehicle.stockNumber,
    condition: vehicle.condition,
  });
  const reply = await applyDisclaimerGuard({
    account,
    text: raw,
    leadId,
    customerText,
    vehicle,
  });
  await updateRedirectStage(row.id, 3, {
    expiresAt: formatUtcSql(new Date(Date.now() + SESSION_TTL_MS)),
  });

  const takeover = await activateHumanTakeover({
    dealershipId: account.dealershipId,
    buyerPhone,
    leadId,
    reason: "ai_redirect_turn3",
    vehicleName: vehicle.vehicle || "",
  });

  return {
    handled: true,
    stage: 3,
    turn: 3,
    turn1Script: row.turn1_script,
    reply,
    redirectId: row.id,
    floorOtd: vehicle.floorOtd,
    takeover,
    aiPaused: true,
  };
}

/**
 * Buyer replied CALL → alert Senior Closer + human takeover.
 */
async function handleCallCommand({ account, leadId, buyerPhone, buyerText }) {
  if (!isCallKeyword(buyerText)) {
    return { handled: false };
  }
  const phone = normalizePhone(buyerPhone) || String(buyerPhone || "").trim();
  const active = await findActiveRedirect({
    dealershipId: account.dealershipId,
    buyerPhone: phone,
    leadId,
  });

  const displayPhone = formatDisplayPhone(phone) || phone;
  const vehicleBit = active?.vehicle_label
    ? ` on ${active.vehicle_label}`
    : "";
  const floorBit =
    active?.floor_otd != null ? ` (floor ${money(active.floor_otd)})` : "";
  const window = callWindowText();
  const alertBody =
    `CALL request: ${displayPhone}${vehicleBit}${floorBit}.` +
    ` Buyer wants the senior salesperson to call — window: ${window}.`;
  const alert = await alertSeniorCloser(account, alertBody);

  const takeover = await activateHumanTakeover({
    dealershipId: account.dealershipId,
    buyerPhone: phone,
    leadId,
    reason: "ai_redirect_call",
    vehicleName: active?.vehicle_label || "",
  });

  if (active) {
    await pool.query(
      `UPDATE ai_buyer_redirects
       SET call_alerted_at = UTC_TIMESTAMP(),
           stage = GREATEST(stage, 3),
           updated_at = UTC_TIMESTAMP()
       WHERE id = ?`,
      [active.id]
    );
  }

  return {
    handled: true,
    stage: active ? Math.max(Number(active.stage) || 0, 3) : 3,
    turn: "CALL",
    reply: callAckText(),
    alert,
    takeover,
    redirectId: active?.id || null,
  };
}

/**
 * Main SMS intercept. Returns { handled, reply, ... } or { handled: false }.
 */
async function handleAiBuyerRedirect({
  account,
  leadId = null,
  buyerPhone,
  buyerText,
  leadVehicle = "",
} = {}) {
  const phone = normalizePhone(buyerPhone) || String(buyerPhone || "").trim();
  if (!account?.dealershipId || !phone) {
    return { handled: false };
  }

  // CALL anytime (even mid-session / after pause)
  const call = await handleCallCommand({
    account,
    leadId,
    buyerPhone: phone,
    buyerText,
  });
  if (call.handled) return call;

  const active = await findActiveRedirect({
    dealershipId: account.dealershipId,
    buyerPhone: phone,
    leadId,
  });

  if (active && Number(active.stage) === 1) {
    return advanceTurn2({ account, leadId, row: active, customerText: buyerText });
  }
  if (active && Number(active.stage) === 2) {
    return advanceTurn3({
      account,
      leadId,
      buyerPhone: phone,
      row: active,
      customerText: buyerText,
    });
  }
  if (active && Number(active.stage) >= 3) {
    // AI already paused — wait for CALL (handled above) or human.
    return { handled: false, stage: 3, aiPaused: true };
  }

  // Turn 1: buyer pushes a dollar figure below the live floor.
  const offers = extractBuyerOffers(buyerText);
  if (!offers.length) return { handled: false };

  const vehicle = await loadAvailableVehicle(account.dealershipId, {
    customerText: buyerText,
    leadVehicle,
  });
  if (!vehicle || !vehicle.available) {
    return { handled: false, reason: "vehicle_unavailable" };
  }

  const offered = Math.min(...offers);
  if (!(offered < vehicle.floorOtd)) {
    return { handled: false, reason: "offer_not_below_floor" };
  }

  return startTurn1({
    account,
    leadId,
    buyerPhone: phone,
    buyerText,
    vehicle,
    offeredPrice: offered,
  });
}

async function getRedirectSummaryForLead(lead) {
  if (!lead) {
    return {
      aiRedirectStage: null,
      aiRedirectTurn: null,
      aiRedirectBadge: null,
      aiRedirectScript: null,
    };
  }
  const row = await findActiveRedirect({
    dealershipId: lead.dealershipId || lead.dealership_id,
    buyerPhone: lead.customerPhone || lead.customer_phone,
    leadId: lead.id,
  });
  if (!row) {
    return {
      aiRedirectStage: null,
      aiRedirectTurn: null,
      aiRedirectBadge: null,
      aiRedirectScript: null,
    };
  }
  const stage = Number(row.stage) || null;
  return {
    aiRedirectStage: stage,
    aiRedirectTurn: stage,
    aiRedirectBadge: stage ? `AI redirect: Turn ${stage}` : null,
    aiRedirectScript: row.turn1_script != null ? Number(row.turn1_script) : null,
    aiRedirectFloorOtd: row.floor_otd != null ? Number(row.floor_otd) : null,
  };
}

module.exports = {
  ET_ZONE,
  AFTER_HOURS_LABEL,
  TURN1_SCRIPTS,
  isCallKeyword,
  callWindowText,
  expiryText,
  callAckText,
  extractBuyerOffers,
  handleAiBuyerRedirect,
  handleCallCommand,
  findActiveRedirect,
  getRedirectSummaryForLead,
  loadAvailableVehicle,
  pickTurn1Script,
  countActiveLeads7d,
};
