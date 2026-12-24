const pool = require("../config/database");
const Conversation = require("../models/Conversation");
const { decryptToken } = require("../utils/tokenCrypto");
const { isQuietHours, nextOpenUtc, formatUtcSql } = require("../utils/dealerClock");
const { sendSms } = require("./smsCarrierService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");
const { withFirstSmsIntro, markFirstSmsSent } = require("./firstSmsService");
const { finishSalesReply, trimToLimit } = require("../utils/aiSalesTalk");
const { prepareSmsSalesTurn, rememberOfferedFromReply } = require("./smsSalesFlow");
const { handleHereArrival } = require("./smsHereService");
const { handleManagerSold, parseSoldTarget } = require("./smsSoldCommandService");
const {
  parseInfoStock,
  extractStockFromText,
  isVipText,
  isFriendlyBillboardText,
  handleBillboardSms,
} = require("./socialBillboardService");
const { guardAiReply } = require("./model31ComplianceGuard");
const { processConversationalTurn } = require("./brain/model31BrainService");
const {
  handleSmsCollisionGuard,
  shouldSkipAiReply,
} = require("./collisionGuardService");
const { isHereArrivalText } = require("./hereArrivalLock");
const {
  handleAiBuyerRedirect,
  isCallKeyword,
} = require("./aiBuyerRedirectService");
const {
  gateInboundEvent,
  auditSuccessfulTurn,
} = require("./m31IntegrityService");
const { isAiPaused } = require("./aiAuthorizationService");

let running = false;

const SMS_MAX_CHARS = 320;

/**
 * Compliance guard for a sales SMS (stock tag, disclaimer, price floor, Reply STOP), kept to
 * 320 characters in total: if the footers push it over, the AI's own words are shortened.
 */
async function guardSmsReply({ text, maxChars = SMS_MAX_CHARS, ...guardOptions }) {
  let core = String(text || "").trim();
  let guarded = await guardAiReply({ ...guardOptions, text: core });
  for (let attempt = 0; attempt < 3 && guarded.text.length > maxChars; attempt += 1) {
    const overflow = guarded.text.length - maxChars;
    const next = trimToLimit(core, core.length - overflow);
    if (!next || next === core || next.length < 40) break;
    core = next;
    guarded = await guardAiReply({ ...guardOptions, text: core });
  }
  return guarded;
}

const CARRIER_STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
const NATURAL_OPT_OUT_PHRASE_RE =
  /(?:^|[^\p{L}])(no\s+me\s+escrib(?:a|as|an)(?:\s+m[aá]s)?|n[uú]mero\s+equivocado|wrong\s+number)(?=$|[^\p{L}])/iu;
const WHOLE_MSG_OPT_OUT_RE = /^[\s¡!¿?.,;:"'-]*(alto|basta)[\s¡!¿?.,;:"'-]*$/iu;

function isCarrierStopKeyword(text) {
  const word = String(text || "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  return CARRIER_STOP_WORDS.has(word);
}

function isNaturalOptOut(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  return NATURAL_OPT_OUT_PHRASE_RE.test(raw) || WHOLE_MSG_OPT_OUT_RE.test(raw);
}

function keywordOf(text) {
  const raw = String(text || "").trim();
  const word = raw.toUpperCase().replace(/[^A-Z]/g, "");
  if (isCarrierStopKeyword(raw) || isNaturalOptOut(raw)) return "STOP";
  if (parseInfoStock(raw) || extractStockFromText(raw)) return "INFO";
  if (isVipText(raw)) return "VIP";
  if (isFriendlyBillboardText(raw)) return "INFO";
  if (["HELP", "INFO"].includes(word)) return "HELP";
  if (["START", "UNSTOP"].includes(word)) return "START";
  if (parseSoldTarget(raw)) return "SOLD";
  // STEP 3: here / I'm here / im here / on the lot / at the lot / arrived
  if (isHereArrivalText(raw)) return "HERE";
  // STEP 7: CALL → Senior Closer alert + human takeover
  if (isCallKeyword(raw) || word === "CALL") return "CALL";
  return "";
}

async function claimNext() {
  const [rows] = await pool.query(
    `SELECT id FROM sms_messages
     WHERE status IN ('queued', 'held')
       AND (send_after IS NULL OR send_after <= UTC_TIMESTAMP())
     ORDER BY created_at ASC
     LIMIT 1`
  );
  if (!rows[0]) return null;
  const [result] = await pool.query(
    `UPDATE sms_messages
     SET status = 'sending', updated_at = UTC_TIMESTAMP()
     WHERE id = ? AND status IN ('queued', 'held')`,
    [rows[0].id]
  );
  if (!result.affectedRows) return null;
  const [full] = await pool.query(`SELECT * FROM sms_messages WHERE id = ? LIMIT 1`, [rows[0].id]);
  return full[0] || null;
}

async function holdForAiPause(message) {
  const sendAfter = formatUtcSql(new Date(Date.now() + 2 * 60 * 1000));
  await mark(message.id, "held", "AI automation is paused", sendAfter);
}

async function mark(id, status, lastError = null, sendAfter = null) {
  await pool.query(
    `UPDATE sms_messages
     SET status = ?, last_error = ?, send_after = ?, updated_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [status, lastError ? String(lastError).slice(0, 255) : null, sendAfter, id]
  );
}

async function loadAccount(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_manager_mobile, senior_closer_mobile, sales_alert_phones,
            sms_manager_email, crm_adf_email, inbound_email, sms_profile_id, sms_status
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  const row = rows[0];
  if (!row) return null;
  if (!row.sms_provider || !row.sms_phone_number || !row.sms_auth_token) return null;
  return {
    dealershipId: row.id,
    dealershipName: row.name,
    timezone: row.timezone || "America/New_York",
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid,
    authToken: decryptToken(row.sms_auth_token),
    phoneNumber: row.sms_phone_number,
    managerMobile: row.sms_manager_mobile || "",
    seniorCloserMobile: row.senior_closer_mobile || "",
    salesAlertPhones: row.sales_alert_phones || "",
    managerEmail: row.sms_manager_email || "",
    crmAdfEmail: row.crm_adf_email || "",
    inboundEmail: row.inbound_email || "",
    carrierProfileId: row.sms_profile_id || null,
    paused: String(row.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED",
  };
}

async function isOptedOut(dealershipId, phone) {
  const [rows] = await pool.query(
    `SELECT 1 AS opted_out FROM sms_opt_outs WHERE dealership_id = ? AND phone_number = ? LIMIT 1`,
    [dealershipId, phone]
  );
  return Boolean(rows[0]);
}

async function setLeadOptedOut(dealershipId, phone, leadId, optedOut) {
  const value = optedOut ? 1 : 0;
  let affected = 0;
  if (leadId) {
    const [result] = await pool.query(
      `UPDATE leads SET opted_out = ? WHERE id = ? AND dealership_id = ?`,
      [value, leadId, dealershipId]
    );
    affected = result.affectedRows || 0;
  }
  if (!affected && phone) {
    await pool.query(
      `UPDATE leads SET opted_out = ? WHERE dealership_id = ? AND customer_phone = ?`,
      [value, dealershipId, phone]
    );
  }
}

async function optOut(dealershipId, phone, leadId) {
  await pool.query(
    `INSERT IGNORE INTO sms_opt_outs (dealership_id, phone_number) VALUES (?, ?)`,
    [dealershipId, phone]
  );
  await setLeadOptedOut(dealershipId, phone, leadId, true);
}

async function optIn(dealershipId, phone, leadId) {
  await pool.query(
    `DELETE FROM sms_opt_outs WHERE dealership_id = ? AND phone_number = ?`,
    [dealershipId, phone]
  );
  await setLeadOptedOut(dealershipId, phone, leadId, false);
}

/** Never text "you're booked" unless an appointment row exists for this lead. */
async function guardSmsBookingClaim(leadId, text, timezone) {
  const { isFalseBookingClaim } = require("./bookingGuard");
  if (!(await isFalseBookingClaim(leadId, text))) return text;
  const Lead = require("../models/Lead");
  const { isRealName } = require("./voiceAppointmentService");
  const { extractRequestedSlot } = require("./smsSalesFlow");
  const { loadDealerHours } = require("./dealerHours");
  const lead = await Lead.findById(leadId);
  const { hours } = await loadDealerHours(lead?.dealershipId);
  const slot = extractRequestedSlot(text, timezone || "America/New_York", hours);
  const when = slot?.withinHours ? slot.label : "that time";
  console.log(`[SMS] Booking guard blocked a false "booked" reply for ${leadId}.`);
  const { ES_BOOKED_CLAIM_RE } = require("./bookingGuard");
  if (ES_BOOKED_CLAIM_RE.test(String(text || "").replace(/[’‘ʼ]/g, "'"))) {
    const cuando = slot?.withinHours && slot.labelEs ? slot.labelEs : "esa hora";
    if (!isRealName(lead?.customerName)) {
      return `¡Perfecto! Antes de apartar ${cuando}, ¿me comparte su nombre completo?`;
    }
    return `Para confirmar, ¿le queda bien ${cuando}? Responda SÍ y se la aparto.`;
  }
  if (!isRealName(lead?.customerName)) {
    return `Great! Before I lock in ${when}, can I get your full name?`;
  }
  return `Just to confirm, does ${when} work for you? Reply YES and I'll lock it in.`;
}

async function sendAndRecord(
  message,
  account,
  text,
  {
    humanize = false,
    path = "sms_worker_reply",
    skipGuard = false,
    applyPriceCompliance = false,
    customerText = "",
    isReengagement = false,
  } = {}
) {
  let outbound = String(text || "").trim();
  if (humanize) {
    // 320 is the AI's own text; the compliance guard below appends the stock tag / disclaimer / STOP.
    outbound = await finishSalesReply(outbound, { label: "SMS", maxLen: 320 });
  }

  if (message.lead_id && outbound) {
    try {
      outbound = await guardSmsBookingClaim(message.lead_id, outbound, account.timezone);
    } catch (err) {
      console.error("[SMS] Booking guard failed:", err.message);
    }
  }

  // STEP 4: MAP floor + price-quote disclaimer + stock/condition + STOP on re-engage.
  if (applyPriceCompliance && outbound) {
    try {
      const guarded = await guardSmsReply({
        dealershipId: account.dealershipId,
        text: outbound,
        leadId: message.lead_id || null,
        customerText: customerText || message.body || "",
        isReengagement: Boolean(isReengagement),
      });
      outbound = guarded.text;
      if (
        guarded.adjusted ||
        guarded.disclaimerAppended ||
        guarded.stockAppended ||
        guarded.stopAppended
      ) {
        console.log(
          `[SMS] Compliance: raised=${guarded.pricesRaised || 0} floor=${guarded.floor || "-"} disclaimer=${guarded.disclaimerAppended} stock=${guarded.stockAppended} stop=${guarded.stopAppended}`
        );
      }
    } catch (err) {
      console.error("[SMS] Compliance guard failed:", err.message);
    }
  }

  let isFirstSms = false;
  if (!skipGuard) {
    const guard = await tcpaConsentGuard({
      dealershipId: account.dealershipId,
      leadId: message.lead_id || null,
      phone: message.from_number,
      path,
    });
    if (!guard.allowed) {
      if (guard.action === "HOLD") {
        await mark(message.id, "held", `TCPA ${guard.reason}`, guard.sendAfterSql);
      } else {
        await mark(message.id, "skipped", `TCPA ${guard.reason}`);
      }
      return {
        sent: false,
        blocked: true,
        action: guard.action,
        reason: guard.reason,
        sendAfter: guard.sendAfterSql || null,
      };
    }

    // B8: first SMS to this number gets the legal-name + opt-out intro.
    const intro = await withFirstSmsIntro({
      dealershipId: account.dealershipId,
      phone: message.from_number,
      body: outbound,
    });
    outbound = intro.body;
    isFirstSms = intro.first;
  }

  await sendSms(account, { to: message.from_number, body: outbound });
  if (isFirstSms) {
    await markFirstSmsSent(account.dealershipId, message.from_number);
  }
  if (message.lead_id) {
    await Conversation.createMessage({
      leadId: message.lead_id,
      senderType: "AI",
      message: outbound,
      channel: "sms",
    });
    await rememberOfferedFromReply(message.lead_id, outbound, account.timezone);
  }
  await mark(message.id, "sent");
  return { sent: true };
}

async function processOne() {
  const message = await claimNext();
  if (!message) return false;
  return processMessage(message);
}

/** Handles one claimed inbound sms_messages row: keywords (STOP/HERE/SOLD...), then the Brain reply. */
async function processMessage(message) {
  try {
    const account = await loadAccount(message.dealership_id);
    if (!account) {
      await mark(message.id, "failed", "Dealership SMS account is missing");
      return true;
    }
    if (account.paused) {
      await mark(message.id, "skipped", "Text account is disconnected");
      return true;
    }

    // STEP 8: staff CLAIM / RESUME only (buyer takeover skip runs after STOP/HERE/SOLD)
    if (/^(claim|resume)\s+\d{4,10}$/i.test(String(message.body || "").trim())) {
      try {
        const collision = await handleSmsCollisionGuard({
          account,
          fromPhone: message.from_number,
          body: message.body,
        });
        if (collision.intercepted) {
          if (collision.reply) {
            await sendAndRecord(message, account, collision.reply, { skipGuard: true });
          } else {
            await mark(message.id, "skipped", collision.reason || "Human Takeover ON");
          }
          console.log(
            `[COLLISION] Staff command for ${message.id}: ${collision.reply || collision.reason}`
          );
          return true;
        }
      } catch (err) {
        console.error("[COLLISION] SMS guard failed:", err.message);
      }
    }

    // Screen 3 / STEP 2 pillar 3: old-leads CSV outreach through Brain (paced 2/sec + TCPA).
    const { isCsvOutreachMessage } = require("./csvLeadOutreachService");
    if (isCsvOutreachMessage(message)) {
      if (await isAiPaused()) {
        await holdForAiPause(message);
        return true;
      }
      if (await isOptedOut(account.dealershipId, message.from_number)) {
        await mark(message.id, "skipped", "Customer texted STOP");
        return true;
      }
      const outreachGate = await shouldSkipAiReply({
        dealershipId: account.dealershipId,
        leadId: message.lead_id,
        buyerPhone: message.from_number,
      });
      if (outreachGate.skip) {
        await mark(message.id, "skipped", "Human Takeover ON");
        return true;
      }
      if (isQuietHours(account.timezone)) {
        const sendAfter = formatUtcSql(nextOpenUtc(account.timezone));
        await mark(message.id, "held", null, sendAfter);
        return true;
      }

      let vehicleInterest = "";
      if (message.lead_id) {
        try {
          const Lead = require("../models/Lead");
          const lead = await Lead.findById(message.lead_id);
          vehicleInterest = lead?.vehicle || "";
        } catch {
          /* ignore */
        }
      }

      const reengageDecision = await processConversationalTurn({
        dealershipId: account.dealershipId,
        dealershipName: account.dealershipName,
        leadId: message.lead_id,
        lastUserMessage: vehicleInterest
          ? `Previously inquired about ${vehicleInterest}`
          : "Previously inquired about a vehicle",
        sales: null,
        persistBuyerPath: true,
        isReengagement: true,
        reengagementType: "old_lead",
        vehicleInterest,
      });

      const outreachSend = await sendAndRecord(
        message,
        account,
        reengageDecision.generatedResponse,
        {
          humanize: true,
          path: "csv_old_leads_outreach",
          applyPriceCompliance: true,
          customerText: reengageDecision.generatedResponse,
          isReengagement: true,
        }
      );
      console.log(
        outreachSend.sent
          ? `[CSV] Brain re-engage sent for ${message.id} path=${reengageDecision.buyerPath}.`
          : `[CSV] Outreach ${outreachSend.action} for ${message.id}: ${outreachSend.reason}.`
      );
      return true;
    }

    const keyword = keywordOf(message.body);
    const name = account.dealershipName || "this dealership";

    if (keyword === "STOP") {
      await optOut(account.dealershipId, message.from_number, message.lead_id);
      // Carriers only auto-reply to standard single-word STOP keywords.
      // Natural phrases ("wrong number", "no me escriban más", "alto", "basta") need our own confirmation.
      const carrierSendsStop =
        isCarrierStopKeyword(message.body) &&
        ["Twilio", "Telnyx", "Plivo", "Bandwidth"].includes(account.providerType);
      if (carrierSendsStop) {
        await mark(message.id, "skipped", "Carrier sends STOP confirmation");
        return true;
      }
      const { detectSpanish, getLeadLanguage } = require("./languageService");
      const isEs =
        detectSpanish(message.body) ||
        /no\s+me\s+escrib|n[uú]mero\s+equivocado|^[\s¡!¿?.,;:"'-]*(?:alto|basta)/iu.test(
          String(message.body || "")
        ) ||
        (message.lead_id ? (await getLeadLanguage(message.lead_id)) === "es" : false);
      const confirmText = isEs
        ? `Listo, ya no recibirá mensajes de ${name}. Responda START si desea volver a recibirlos.`
        : `You are unsubscribed from ${name} texts and will not be texted again. Reply START to opt back in.`;
      await sendAndRecord(message, account, confirmText, { skipGuard: true });
      return true;
    }

    // STEP 4/5: "yes / bought / I took the Mazda" → confirm visit or create POST_VISIT_SMS_CONFIRMED
    try {
      const {
        handleCheckInPurchaseConfirmation,
      } = require("./attributionTracker");
      const purchase = await handleCheckInPurchaseConfirmation({
        dealershipId: account.dealershipId,
        customerPhone: message.from_number,
        body: message.body,
        leadId: message.lead_id,
      });
      if (purchase.handled && purchase.confirmed) {
        await mark(
          message.id,
          "skipped",
          purchase.visitType === "post_visit_sms_confirmed" ||
          purchase.visitType === "POST_VISIT_SMS_CONFIRMED"
            ? "Purchase SMS visit saved"
            : "Buyer purchase confirmed"
        );
        console.log(
          `[VISIT-CHECKIN] Buyer purchase for ${message.from_number}` +
            (purchase.visitType ? ` type=${purchase.visitType}` : "") +
            (purchase.billedCount
              ? `; pending→billed=${purchase.billedCount}`
              : "")
        );
        return true;
      }
    } catch (err) {
      console.error("[VISIT-CHECKIN] Purchase confirm failed:", err.message);
    }

    // Billboard: after STOP, run / confirm multi-rep lock/assign (idempotent with inbound).
    try {
      const { applyBillboardRepScan } = require("./billboardRepScanService");
      await applyBillboardRepScan({
        dealershipId: account.dealershipId,
        leadId: message.lead_id,
        phone: message.from_number,
        text: message.body,
        skipStop: true,
      });
    } catch (err) {
      console.error("[BILLBOARD] Worker rep scan failed:", err.message);
    }

    if (keyword === "HELP") {
      await sendAndRecord(
        message,
        account,
        `${name} texts. Reply STOP to unsubscribe. Message and data rates may apply.`,
        { skipGuard: true }
      );
      return true;
    }

    if (keyword === "START") {
      await optIn(account.dealershipId, message.from_number, message.lead_id);
      await sendAndRecord(
        message,
        account,
        `You are subscribed to texts from ${name} again. Reply STOP to unsubscribe.`,
        { skipGuard: true }
      );
      return true;
    }

    if (keyword === "SOLD") {
      const sold = await handleManagerSold({ message, account });
      if (sold?.handled) {
        await sendAndRecord(message, account, sold.reply, { skipGuard: true });
        console.log(`[SOLD] Manager command handled for message ${message.id}.`);
        return true;
      }
    }

    if (keyword === "HERE") {
      const arrival = await handleHereArrival({ message, account });
      if (await isAiPaused()) {
        await mark(message.id, "skipped", "AI automation is paused");
        console.log(`[HERE] Arrival saved for ${message.id}; AI buyer reply paused.`);
        return true;
      }
      const hereSend = await sendAndRecord(message, account, arrival.johnReply, {
        path: "sms_here_reply",
      });
      console.log(
        hereSend.sent
          ? `[HERE] Arrival handled for message ${message.id}.`
          : `[HERE] Customer reply ${hereSend.action} for message ${message.id}: ${hereSend.reason}.`
      );
      return true;
    }

    if (await isOptedOut(account.dealershipId, message.from_number)) {
      await mark(message.id, "skipped", "Customer texted STOP");
      return true;
    }

    if (keyword === "INFO" || keyword === "VIP") {
      if (await isAiPaused()) {
        await holdForAiPause(message);
        return true;
      }
      const billboard = await handleBillboardSms({ message, account });
      if (billboard?.handled) {
        const billboardSend = await sendAndRecord(message, account, billboard.reply, {
          path: "sms_billboard_reply",
        });
        console.log(
          billboardSend.sent
            ? `[BILLBOARD] ${billboard.kind} handled for message ${message.id}.`
            : `[BILLBOARD] Reply ${billboardSend.action} for message ${message.id}: ${billboardSend.reason}.`
        );
        return true;
      }
    }

    // B5: SOC integrity firewall before AI redirect / Brain (STOP/HERE/SOLD already handled).
    let integrityGate = {
      blocked: false,
      flagForScreen4: false,
      reason: "PASSED",
      scores: { manipulation: 0, toxicity: 0 },
    };
    try {
      integrityGate = await gateInboundEvent({
        dealershipId: account.dealershipId,
        channel: "sms",
        text: message.body,
        authorId: message.from_number || "buyer",
        leadId: message.lead_id,
        correlationId: message.id,
      });
      if (integrityGate.blocked) {
        await mark(message.id, "skipped", integrityGate.reason || "PROMPT_INJECTION_BLOCKED");
        console.log(
          `[INTEGRITY] Blocked SMS ${message.id}: ${integrityGate.reason}`
        );
        return true;
      }
    } catch (err) {
      console.error("[INTEGRITY] SMS gate failed:", err.message);
    }

    // STEP 7: AI-buyer redirect (CALL anytime, even after hours / during takeover).
    {
      let leadVehicle = "";
      if (message.lead_id) {
        try {
          const Lead = require("../models/Lead");
          const lead = await Lead.findById(message.lead_id);
          leadVehicle = lead?.vehicle || "";
        } catch {
          /* ignore */
        }
      }
      try {
        const redirect = await handleAiBuyerRedirect({
          account,
          leadId: message.lead_id,
          buyerPhone: message.from_number,
          buyerText: message.body,
          leadVehicle,
        });
        if (redirect?.handled && redirect.reply) {
          if (await isAiPaused()) {
            await mark(message.id, "skipped", "AI automation is paused");
            console.log(`[AI-REDIRECT] Handoff saved for ${message.id}; AI buyer reply paused.`);
            return true;
          }
          const redirectSend = await sendAndRecord(message, account, redirect.reply, {
            path: "sms_ai_redirect",
            applyPriceCompliance: Number(redirect.turn) === 2 || Number(redirect.turn) === 3,
            customerText: message.body,
          });
          try {
            await auditSuccessfulTurn({
              dealershipId: account.dealershipId,
              channel: "sms",
              text: message.body,
              authorId: message.from_number || "buyer",
              leadId: message.lead_id,
              correlationId: message.id,
              screen4Flagged: integrityGate.flagForScreen4,
              modelOutput: {
                path: "sms_ai_redirect",
                turn: redirect.turn,
                stage: redirect.stage,
                reply: redirect.reply,
              },
            });
          } catch (err) {
            console.error("[INTEGRITY] redirect audit failed:", err.message);
          }
          console.log(
            redirectSend.sent
              ? `[AI-REDIRECT] Turn ${redirect.turn} for ${message.id} script=${redirect.turn1Script || "-"} stage=${redirect.stage}`
              : `[AI-REDIRECT] Reply ${redirectSend.action} for ${message.id}: ${redirectSend.reason}.`
          );
          return true;
        }
      } catch (err) {
        console.error("[AI-REDIRECT] handler failed:", err.message);
      }
    }

    if (isQuietHours(account.timezone)) {
      const sendAfter = formatUtcSql(nextOpenUtc(account.timezone));
      await mark(message.id, "held", null, sendAfter);
      console.log(`[SMS] Held message ${message.id} until ${sendAfter} UTC.`);
      return true;
    }

    // Screen 2 / STEP 8: Human Takeover toggle OR 48h Collision Guard → skip AI (inbound already saved).
    {
      const gate = await shouldSkipAiReply({
        dealershipId: account.dealershipId,
        leadId: message.lead_id,
        buyerPhone: message.from_number,
      });
      if (gate.skip) {
        await mark(message.id, "skipped", "Human Takeover ON");
        console.log(`[SMS] Skipped AI reply for ${message.id}: ${gate.reason}.`);
        return true;
      }
    }

    if (await isAiPaused()) {
      await holdForAiPause(message);
      console.log(`[SMS] Held AI reply for ${message.id}: AI automation is paused.`);
      return true;
    }

    // STEP 7: Service → sales — buyer reply after trade-in offer → alert Sales Manager.
    let isServiceToSales = false;
    if (message.lead_id) {
      try {
        const {
          isPendingServiceSalesReply,
          alertManagerOnServiceReply,
        } = require("./serviceToSalesService");
        if (await isPendingServiceSalesReply(message.lead_id)) {
          isServiceToSales = true;
          const Lead = require("../models/Lead");
          const lead = await Lead.findById(message.lead_id);
          const alert = await alertManagerOnServiceReply({
            account,
            lead,
            buyerText: message.body,
          });
          console.log(
            alert.alerted
              ? `[SERVICE→SALES] Manager alerted for ${message.lead_id}: ${alert.phones.join(",")}`
              : `[SERVICE→SALES] Manager alert skipped (${alert.reason}) for ${message.lead_id}`
          );
        }
      } catch (err) {
        console.error("[SERVICE→SALES] reply hook failed:", err.message);
      }
    }

    // STEP 1 Brain core: last 10 msgs → match cars → reply → save buyer_path (+ fallback).
    const sales = await prepareSmsSalesTurn({
      dealershipId: account.dealershipId,
      timezone: account.timezone,
      leadId: message.lead_id,
      text: message.body,
    });
    const decision = await processConversationalTurn({
      dealershipId: account.dealershipId,
      dealershipName: name,
      leadId: message.lead_id,
      lastUserMessage: message.body,
      sales,
      persistBuyerPath: true,
      isServiceToSales,
    });
    const aiSend = await sendAndRecord(message, account, decision.generatedResponse, {
      humanize: true,
      path: isServiceToSales ? "service_to_sales_reply" : "sms_ai_reply",
      applyPriceCompliance: true,
      customerText: message.body,
    });
    try {
      await auditSuccessfulTurn({
        dealershipId: account.dealershipId,
        channel: "sms",
        text: message.body,
        authorId: message.from_number || "buyer",
        leadId: message.lead_id,
        correlationId: message.id,
        screen4Flagged: integrityGate.flagForScreen4,
        reasonCode: decision.usedFallback ? "FALLBACK" : "PASSED",
        modelOutput: {
          path: isServiceToSales ? "service_to_sales_reply" : "sms_ai_reply",
          buyerPath: decision.buyerPath,
          stage: decision.stage,
          strategyUsed: decision.strategyUsed,
          usedFallback: Boolean(decision.usedFallback),
          reply: decision.generatedResponse,
        },
      });
    } catch (err) {
      console.error("[INTEGRITY] SMS turn audit failed:", err.message);
    }
    console.log(
      aiSend.sent
        ? `[BRAIN] Sent reply for ${message.id} path=${decision.buyerPath} strategy=${decision.strategyUsed} fallback=${decision.usedFallback} matches=${decision.inventoryMatches?.length || 0}.`
        : `[BRAIN] Reply ${aiSend.action} for ${message.id}: ${aiSend.reason}.`
    );
    return true;
  } catch (err) {
    console.error(`[SMS] Message ${message.id} failed:`, err.message);
    await mark(message.id, "failed", err.message);
    return true;
  }
}

async function processSmsQueue() {
  if (running) return;
  running = true;
  try {
    for (let i = 0; i < 5; i += 1) {
      const worked = await processOne();
      if (!worked) break;
    }
  } finally {
    running = false;
  }
}

module.exports = {
  processSmsQueue,
  processMessage,
  guardSmsReply,
  SMS_MAX_CHARS,
  keywordOf,
  isCarrierStopKeyword,
  isNaturalOptOut,
  guardSmsBookingClaim,
};
