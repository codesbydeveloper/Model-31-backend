/**
 * STEP 2 / Eyes: Daily Inventory Rescue cron.
 * Node + MySQL (no Redis). Schedule: 10:00 AM ET once daily.
 *
 * Rebuilds client sample with fixed:
 * - fresh CSV check (ingestion_batches completed within 48h)
 * - previous-price lookup (prior inventory_versions row)
 * - new/used condition from mileage
 * - phone not empty
 */
const pool = require("../config/database");
const Conversation = require("../models/Conversation");
const { decryptToken } = require("../utils/tokenCrypto");
const { normalizePhone } = require("../utils/smsPhone");
const { isQuietHours, partsInZone, formatUtcSql } = require("../utils/dealerClock");
const smsCarrierService = require("./smsCarrierService");
const tcpaConsentGuardService = require("./tcpaConsentGuard");
const { guardAiReply } = require("./model31ComplianceGuard");
const { processConversationalTurn } = require("./brain/model31BrainService");
const collisionGuardService = require("./collisionGuardService");
const { isDealerFeedHealthy } = require("./vanishedVinBillingEngine");
const { isAiPaused } = require("./aiAuthorizationService");

const AGED_DAYS_THRESHOLD = 30;
const BUYER_COOLDOWN_DAYS = 14;
const MAX_DAILY_TEXTS_PER_DEALER = 25;
const PACING_DELAY_MS = 500; // 2 messages/second
const ET_ZONE = "America/New_York";
const CRON_HOUR_ET = 10;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** In-memory once-per-day guard (process lifetime). */
const ranDayKeys = new Set();

function dayKeyEt(now = new Date()) {
  const p = partsInZone(now, ET_ZONE);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function isEyesCronHour(now = new Date()) {
  return Number(partsInZone(now, ET_ZONE).hour) === CRON_HOUR_ET;
}

function conditionFromMileage(mileage) {
  const n = Number(mileage);
  if (!Number.isFinite(n) || n <= 200) return "New";
  return "Pre-Owned";
}

function firstNameOf(fullName) {
  const name = String(fullName || "").trim();
  if (!name) return "there";
  return name.split(/\s+/)[0] || "there";
}

function carLabelOf(car) {
  return (
    [car.year, car.make, car.model, car.trim].filter(Boolean).join(" ").trim() ||
    String(car.vehicle || "").trim() ||
    "vehicle"
  );
}

function stockTagOf(car) {
  return (
    String(car.stock_number || car.stockNumber || "").trim() ||
    (car.vin ? String(car.vin).slice(-6) : "")
  );
}

async function loadConnectedDealers(dealershipId = null) {
  const params = [];
  let where = `sms_provider IS NOT NULL
       AND sms_phone_number IS NOT NULL
       AND sms_auth_token IS NOT NULL
       AND UPPER(COALESCE(sms_status, 'CONNECTED')) <> 'DISCONNECTED'`;
  if (dealershipId) {
    where += ` AND id = ?`;
    params.push(dealershipId);
  }
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_profile_id, sms_status
     FROM dealerships
     WHERE ${where}`,
    params
  );
  return rows || [];
}

function toSmsAccount(row) {
  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch {
    return null;
  }
  if (!authToken) return null;
  return {
    dealershipId: row.id,
    dealershipName: row.name || "the dealership",
    timezone: row.timezone || ET_ZONE,
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid,
    authToken,
    phoneNumber: row.sms_phone_number,
    carrierProfileId: row.sms_profile_id || null,
  };
}

async function loadOemDisclaimer(dealershipId) {
  const [rows] = await pool.query(
    `SELECT oem_legal_disclaimer
     FROM dealership_settings
     WHERE dealership_id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return String(rows[0]?.oem_legal_disclaimer || "").trim();
}

/**
 * Fresh CSV gate — completed inventory CSV within 48h.
 * (Fixed from client's broken incomplete SQL.)
 */
async function hasFreshCsvFeed(dealershipId, now = new Date()) {
  const health = await isDealerFeedHealthy(dealershipId, { now });
  if (!health.healthy && health.reason === "FEED_STALE_NO_CSV_48H") {
    return { ok: false, reason: health.reason, ...health };
  }
  // Mass-drop pause also means feed is unsafe for outreach
  if (!health.healthy && health.reason === "FEED_MASS_DROP_PAUSE") {
    return { ok: false, reason: health.reason, ...health };
  }
  if (!health.healthy) {
    return { ok: false, reason: health.reason || "FEED_UNHEALTHY", ...health };
  }
  return { ok: true, ...health };
}

/**
 * Aged (>= 30 days) OR price drop vs previous inventory_versions price.
 * Previous-price lookup fixed: prior version by created_at DESC OFFSET 1.
 */
async function findRescueCandidateVehicles(dealershipId) {
  const [rows] = await pool.query(
    `SELECT
       v.id AS vehicle_id,
       v.vin,
       v.stock_number,
       v.year,
       v.make,
       v.model,
       v.trim,
       v.vehicle,
       v.mileage,
       v.color,
       v.price AS asking_price,
       v.min_price AS otd_floor_price,
       v.oem_map_price,
       v.arrived_at,
       v.status,
       DATEDIFF(UTC_DATE(), DATE(COALESCE(v.arrived_at, v.created_at))) AS days_in_stock,
       (
         SELECT iv.price
         FROM inventory_versions iv
         WHERE iv.dealership_id = v.dealership_id
           AND iv.vin = v.vin
         ORDER BY iv.created_at DESC
         LIMIT 1 OFFSET 1
       ) AS previous_price
     FROM merchandising_vehicles v
     WHERE v.dealership_id = ?
       AND v.status = 'LIVE'
       AND v.vin IS NOT NULL
       AND TRIM(v.vin) <> ''
     ORDER BY days_in_stock DESC
     LIMIT 80`,
    [dealershipId]
  );

  return (rows || [])
    .map((car) => {
      const asking = Number(car.asking_price) || 0;
      const previous = car.previous_price != null ? Number(car.previous_price) : null;
      const priceDropAmount =
        previous != null && Number.isFinite(previous) && previous > asking
          ? previous - asking
          : 0;
      const days = Number(car.days_in_stock) || 0;
      const aged = days >= AGED_DAYS_THRESHOLD;
      const dropped = priceDropAmount > 0;
      if (!aged && !dropped) return null;

      return {
        ...car,
        asking_price: asking,
        previous_price: previous,
        priceDropAmount,
        days_in_stock: days,
        status: "available",
        condition: conditionFromMileage(car.mileage),
        rescueReason: dropped ? "price_drop" : "aged_inventory",
        stockNumber: car.stock_number || "",
        minPrice: car.otd_floor_price != null ? Number(car.otd_floor_price) : null,
        oemMapPrice: car.oem_map_price != null ? Number(car.oem_map_price) : null,
      };
    })
    .filter(Boolean);
}

/**
 * Warm/silent buyers who asked about same make/model, quiet 48h+, phone not empty.
 */
async function findMatchingBuyersForVehicle(dealershipId, car) {
  const make = String(car.make || "").trim();
  const model = String(car.model || "").trim();
  if (!make && !model) return [];

  const makeLike = make ? `%${make}%` : null;
  const modelLike = model ? `%${model}%` : null;

  const interestBits = [];
  const params = [dealershipId];
  if (modelLike) {
    interestBits.push("l.vehicle LIKE ?");
    params.push(modelLike);
  }
  if (makeLike && modelLike) {
    interestBits.push("(l.vehicle LIKE ? AND l.vehicle LIKE ?)");
    params.push(makeLike, modelLike);
  } else if (makeLike) {
    interestBits.push("l.vehicle LIKE ?");
    params.push(makeLike);
  }

  const [leads] = await pool.query(
    `SELECT
       l.id AS lead_id,
       l.customer_phone,
       l.customer_name,
       l.vehicle AS vehicle_interest,
       l.buyer_tier,
       l.status,
       l.opted_out,
       l.human_takeover,
       MAX(CASE WHEN m.sender_type IN ('CUSTOMER', 'BUYER') THEN m.created_at END) AS last_customer_at
     FROM leads l
     LEFT JOIN conversation_messages m ON m.lead_id = l.id
     WHERE l.dealership_id = ?
       AND l.customer_phone IS NOT NULL
       AND TRIM(l.customer_phone) <> ''
       AND UPPER(COALESCE(l.status, '')) NOT IN ('SOLD', 'CLOSED', 'LOST', 'DEAD')
       AND COALESCE(l.opted_out, 0) = 0
       AND COALESCE(l.human_takeover, 0) = 0
       AND l.vehicle IS NOT NULL
       AND TRIM(l.vehicle) <> ''
       AND (${interestBits.join(" OR ")})
     GROUP BY l.id
     HAVING last_customer_at IS NULL
         OR last_customer_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 48 HOUR)
     ORDER BY last_customer_at IS NULL ASC, last_customer_at DESC
     LIMIT 10`,
    params
  );

  return (leads || [])
    .map((row) => {
      const phone = normalizePhone(row.customer_phone);
      if (!phone) return null; // phone not empty / valid E.164
      return {
        leadId: row.lead_id,
        phone,
        fullName: row.customer_name || "",
        vehicleInterest: row.vehicle_interest || "",
        buyerPath: String(row.buyer_tier || "REGULAR").toUpperCase(),
        lastTouchAt: row.last_customer_at || null,
      };
    })
    .filter(Boolean);
}

async function isVinSold(dealershipId, vin) {
  if (!vin) return true;
  const [live] = await pool.query(
    `SELECT 1 AS ok FROM merchandising_vehicles
     WHERE dealership_id = ? AND vin = ? AND status = 'LIVE'
     LIMIT 1`,
    [dealershipId, vin]
  );
  if (!live[0]) return true;

  const [sold] = await pool.query(
    `SELECT 1 AS ok FROM sold_attribution_log
     WHERE dealership_id = ? AND vin = ?
     LIMIT 1`,
    [dealershipId, vin]
  );
  return Boolean(sold[0]);
}

async function isBuyerSold(dealershipId, phone, leadId) {
  if (leadId) {
    const [leadRows] = await pool.query(
      `SELECT status FROM leads WHERE id = ? AND dealership_id = ? LIMIT 1`,
      [leadId, dealershipId]
    );
    const st = String(leadRows[0]?.status || "").toUpperCase();
    if (st === "SOLD" || st === "CLOSED") return true;
  }
  const [rows] = await pool.query(
    `SELECT 1 AS ok FROM sold_attribution_log
     WHERE dealership_id = ?
       AND lead_id = ?
     LIMIT 1`,
    [dealershipId, leadId || ""]
  );
  if (rows[0]) return true;

  // phone match via leads that are sold
  const [phoneSold] = await pool.query(
    `SELECT 1 AS ok FROM leads
     WHERE dealership_id = ?
       AND customer_phone = ?
       AND UPPER(COALESCE(status, '')) IN ('SOLD', 'CLOSED')
     LIMIT 1`,
    [dealershipId, phone]
  );
  return Boolean(phoneSold[0]);
}

async function isOptedOut(dealershipId, phone) {
  const [rows] = await pool.query(
    `SELECT 1 AS ok FROM sms_opt_outs
     WHERE dealership_id = ? AND phone_number = ?
     LIMIT 1`,
    [dealershipId, phone]
  );
  return Boolean(rows[0]);
}

async function isOnEyesCooldown(dealershipId, phone, now = new Date()) {
  const [rows] = await pool.query(
    `SELECT sent_at FROM eyes_rescue_cooldowns
     WHERE dealership_id = ? AND phone_number = ?
     LIMIT 1`,
    [dealershipId, phone]
  );
  const sentAt = rows[0]?.sent_at;
  if (!sentAt) return false;
  const then = new Date(sentAt);
  if (Number.isNaN(then.getTime())) return false;
  const ageMs = now.getTime() - then.getTime();
  return ageMs < BUYER_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
}

async function markEyesCooldown({
  dealershipId,
  phone,
  leadId,
  vin,
  stockNumber,
  rescueReason,
  preview,
  now = new Date(),
}) {
  await pool.query(
    `INSERT INTO eyes_rescue_cooldowns
      (dealership_id, phone_number, lead_id, vin, stock_number, rescue_reason, message_preview, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       lead_id = VALUES(lead_id),
       vin = VALUES(vin),
       stock_number = VALUES(stock_number),
       rescue_reason = VALUES(rescue_reason),
       message_preview = VALUES(message_preview),
       sent_at = VALUES(sent_at)`,
    [
      dealershipId,
      phone,
      leadId || null,
      vin || null,
      stockNumber || null,
      rescueReason || null,
      String(preview || "").slice(0, 255),
      formatUtcSql(now),
    ]
  );
}

async function countSentToday(dealershipId, now = new Date()) {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM eyes_rescue_cooldowns
     WHERE dealership_id = ?
       AND DATE(sent_at) = DATE(?)`,
    [dealershipId, formatUtcSql(now)]
  );
  return Number(rows[0]?.cnt || 0);
}

function fallbackRescueText({ firstName, car, carLabel }) {
  if (car.rescueReason === "price_drop") {
    return (
      `Hey ${firstName}, quick heads-up—we just dropped the price on our ${carLabel}` +
      ` to $${Number(car.asking_price).toLocaleString("en-US")}!` +
      ` Want me to set aside time for a quick spin?`
    );
  }
  return (
    `Hey ${firstName}, just checking in—our ${carLabel} is still available on the lot` +
    ` if you'd like to swing by for a quick look!`
  );
}

async function buildRescueReply({ account, buyer, car }) {
  const firstName = firstNameOf(buyer.fullName);
  const carLabel = carLabelOf(car);
  let replyText = "";

  try {
    const triggerPrompt =
      car.rescueReason === "price_drop"
        ? `Daily Inventory Rescue: Our ${carLabel} just had a $${Number(
            car.priceDropAmount
          ).toLocaleString("en-US")} price adjustment to $${Number(
            car.asking_price
          ).toLocaleString(
            "en-US"
          )}. Reach out briefly to ${firstName} and ask if they want to come see it.`
        : `Daily Inventory Rescue: Our ${carLabel} is available in stock. Check in briefly with ${firstName} and offer a quick VIP test drive.`;

    const decision = await processConversationalTurn({
      dealershipId: account.dealershipId,
      dealershipName: account.dealershipName,
      leadId: buyer.leadId,
      lastUserMessage: triggerPrompt,
      sales: null,
      persistBuyerPath: false,
      isReengagement: true,
      reengagementType: "daily_inventory_rescue",
      vehicleInterest: carLabel,
      maxReplyLen: 320,
    });
    replyText = String(decision.generatedResponse || "").trim();
  } catch (err) {
    console.error("[EYES] Brain failed:", err.message);
  }

  if (!replyText) {
    replyText = fallbackRescueText({ firstName, car, carLabel });
  }

  const guarded = await guardAiReply({
    dealershipId: account.dealershipId,
    text: replyText,
    leadId: buyer.leadId,
    customerText: buyer.vehicleInterest || carLabel,
    vehicleHint: {
      vin: car.vin,
      stockNumber: car.stock_number || car.stockNumber,
      condition: car.condition,
      floorPrice: car.minPrice || car.otd_floor_price,
      oemMapPrice: car.oemMapPrice || car.oem_map_price,
      vehicle: carLabel,
    },
    isReengagement: true,
  });
  replyText = guarded.text;

  // Ensure STOP footer even if guard skipped (no $)
  if (!/reply\s+stop/i.test(replyText)) {
    replyText = `${replyText.trim()}\n\nReply STOP to opt out.`;
  }

  // Stock/condition if price present and guard missed it
  const stock = stockTagOf(car);
  if (/\$/.test(replyText) && stock && !/stock\s*#/i.test(replyText)) {
    replyText = replyText.replace(
      /(\$\s?[\d,]+)/,
      `$1 (Stock #${stock} · ${car.condition})`
    );
  }

  return replyText;
}

/**
 * Main Eyes worker. Safe to call from hourly tick (self-gates to 10 AM ET once/day)
 * or force with { force: true } for smoke tests.
 */
async function runDailyInventoryRescueCron({
  now = new Date(),
  force = false,
  dealershipId = null,
  dryRun = false,
  skipFeedCheck = false,
  skipQuietHours = false,
} = {}) {
  if (await isAiPaused()) {
    return { ran: false, reason: "AI_AUTOMATION_PAUSED", sent: 0 };
  }

  if (!force) {
    if (!isEyesCronHour(now)) {
      return { ran: false, reason: "NOT_10AM_ET", sent: 0 };
    }
    const key = dayKeyEt(now);
    if (ranDayKeys.has(key) && !dealershipId) {
      return { ran: false, reason: "ALREADY_RAN_TODAY", sent: 0, dayKey: key };
    }
    ranDayKeys.add(key);
  }

  const dealers = await loadConnectedDealers(dealershipId);
  let totalSent = 0;
  let dealersSkipped = 0;
  const results = [];

  for (const row of dealers) {
    const account = toSmsAccount(row);
    if (!account) {
      dealersSkipped += 1;
      continue;
    }

    const tz = account.timezone || ET_ZONE;
    // 1) TCPA window 8 AM–9 PM local
    if (!skipQuietHours && isQuietHours(tz, now)) {
      dealersSkipped += 1;
      results.push({
        dealershipId: account.dealershipId,
        skipped: true,
        reason: "QUIET_HOURS",
      });
      continue;
    }

    // 2) Fresh CSV within 48h (rebuild of client's broken feed gate)
    if (!skipFeedCheck) {
      const feed = await hasFreshCsvFeed(account.dealershipId, now);
      if (!feed.ok) {
        dealersSkipped += 1;
        results.push({
          dealershipId: account.dealershipId,
          skipped: true,
          reason: feed.reason,
        });
        continue;
      }
    }

    const candidates = await findRescueCandidateVehicles(account.dealershipId);
    if (!candidates.length) {
      results.push({
        dealershipId: account.dealershipId,
        skipped: true,
        reason: "NO_CANDIDATES",
      });
      continue;
    }

    let sentToday = dryRun ? 0 : await countSentToday(account.dealershipId, now);
    let sentForDealer = 0;

    for (const car of candidates) {
      if (sentToday >= MAX_DAILY_TEXTS_PER_DEALER) break;

      if (await isVinSold(account.dealershipId, car.vin)) continue;

      const buyers = await findMatchingBuyersForVehicle(account.dealershipId, car);
      for (const buyer of buyers) {
        if (sentToday >= MAX_DAILY_TEXTS_PER_DEALER) break;

        if (!buyer.phone) continue; // phone not empty
        if (await isOptedOut(account.dealershipId, buyer.phone)) continue;

        const gate = await collisionGuardService.shouldSkipAiReply({
          dealershipId: account.dealershipId,
          leadId: buyer.leadId,
          buyerPhone: buyer.phone,
        });
        if (gate.skip) continue;

        if (await isBuyerSold(account.dealershipId, buyer.phone, buyer.leadId)) {
          continue;
        }
        if (await isOnEyesCooldown(account.dealershipId, buyer.phone, now)) continue;

        const replyText = await buildRescueReply({ account, buyer, car });

        if (dryRun) {
          sentForDealer += 1;
          sentToday += 1;
          totalSent += 1;
          results.push({
            dealershipId: account.dealershipId,
            leadId: buyer.leadId,
            phone: buyer.phone,
            vin: car.vin,
            rescueReason: car.rescueReason,
            dryRun: true,
            body: replyText,
          });
          continue;
        }

        const guard = await tcpaConsentGuardService.tcpaConsentGuard({
          dealershipId: account.dealershipId,
          leadId: buyer.leadId,
          phone: buyer.phone,
          path: "eyes_inventory_rescue",
          now,
        });
        if (!guard.allowed) continue;

        try {
          await smsCarrierService.sendSms(account, { to: buyer.phone, body: replyText });
          await Conversation.createMessage({
            leadId: buyer.leadId,
            senderType: "AI",
            message: replyText,
            channel: "sms",
          });
          await markEyesCooldown({
            dealershipId: account.dealershipId,
            phone: buyer.phone,
            leadId: buyer.leadId,
            vin: car.vin,
            stockNumber: car.stock_number,
            rescueReason: car.rescueReason,
            preview: replyText,
            now,
          });
          sentForDealer += 1;
          sentToday += 1;
          totalSent += 1;
          results.push({
            dealershipId: account.dealershipId,
            leadId: buyer.leadId,
            phone: buyer.phone,
            vin: car.vin,
            rescueReason: car.rescueReason,
            sent: true,
          });
        } catch (err) {
          console.error(
            `[EYES] Send failed ${account.dealershipId} ${buyer.phone}:`,
            err.message
          );
          results.push({
            dealershipId: account.dealershipId,
            leadId: buyer.leadId,
            phone: buyer.phone,
            sent: false,
            reason: err.message || "send_failed",
          });
        }

        await sleep(PACING_DELAY_MS);
      }
    }

    if (sentForDealer) {
      console.log(
        `[EYES] ${account.dealershipName}: sent ${sentForDealer} rescue text(s).`
      );
    }
  }

  return {
    ran: true,
    force: Boolean(force),
    dryRun: Boolean(dryRun),
    dayKey: dayKeyEt(now),
    sent: totalSent,
    dealers: dealers.length,
    dealersSkipped,
    results,
  };
}

/**
 * Hourly tick wrapper — runs Eyes only at 10:00 AM ET.
 */
async function runEyesRescueTick(now = new Date()) {
  return runDailyInventoryRescueCron({ now, force: false });
}

module.exports = {
  AGED_DAYS_THRESHOLD,
  BUYER_COOLDOWN_DAYS,
  MAX_DAILY_TEXTS_PER_DEALER,
  PACING_DELAY_MS,
  CRON_HOUR_ET,
  ET_ZONE,
  conditionFromMileage,
  hasFreshCsvFeed,
  findRescueCandidateVehicles,
  findMatchingBuyersForVehicle,
  isOnEyesCooldown,
  markEyesCooldown,
  runDailyInventoryRescueCron,
  runEyesRescueTick,
  isEyesCronHour,
  dayKeyEt,
};
