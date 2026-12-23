/**
 * SMS / Email simulator — runs AI-vs-AI text conversations through the REAL Model 31 text path.
 *
 *   node scripts/simulateSmsAndEmail.js             (5 scenarios x 3 runs x 2 channels = 15 SMS + 15 Email)
 *   node scripts/simulateSmsAndEmail.js --runs=1     (quick smoke run)
 *   node scripts/simulateSmsAndEmail.js --skip-email / --skip-sms / --scenario=2
 *
 * Per buyer turn this runs exactly what production runs, minus the carrier send itself:
 *   save CUSTOMER message -> prepareSmsSalesTurn -> model31BrainService.processConversationalTurn
 *   (channel "sms" maxReplyLen 320 / channel "email" maxReplyLen 600, same as smsWorkerService
 *   and emailInboundService.answerQuestion) -> SMS: humanizeSalesText + guardSmsBookingClaim
 *   -> model31ComplianceGuard.guardAiReply (stock # / condition tag, OEM disclaimer, MAP floor
 *   clamp, Reply STOP on re-engagement) -> save AI message (+ rememberOfferedFromReply on SMS).
 * The old-lead scenario opens with the real CSV-outreach Brain call (isReengagement), as in
 * smsWorkerService. Writes sms_email_simulation_report.md.
 *
 * Runs against the local DB on the Drive Us demo dealer. Seeds 4 sample cars, a sim
 * salesperson host (so bookings can complete), and the dealer OEM disclaimer if none is on
 * file; sim leads and every row they create are deleted afterwards and the disclaimer/host
 * are restored/removed. Nothing is sent to any carrier or mailbox.
 */
require("dotenv").config({ quiet: true });

const fs = require("fs/promises");
const path = require("path");

const pool = require("../src/config/database");
const Lead = require("../src/models/Lead");
const Conversation = require("../src/models/Conversation");
const { processConversationalTurn } = require("../src/services/brain/model31BrainService");
const { prepareSmsSalesTurn, rememberOfferedFromReply } = require("../src/services/smsSalesFlow");
const {
  guardAiReply,
  extractQuotedPrices,
  hasPriceQuote,
  quotesTradeInValue,
} = require("../src/services/model31ComplianceGuard");
const { humanizeSalesText } = require("../src/utils/aiSalesTalk");
const { guardSmsBookingClaim } = require("../src/services/smsWorkerService");
const { isFalseBookingClaim } = require("../src/services/bookingGuard");

const DEALER_ID = process.env.SIM_DEALER_ID || "dlr_driveus";
const SIM_PHONE_PREFIX = "+1305556";
const VEHICLE_PREFIX = "mv_smsim_";
const HOST_USER_ID = "user_simsms_host1";
const BUYER_MODEL = process.env.SIM_BUYER_MODEL || "gpt-4o-mini";
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const DEALER_DISCLAIMER = "Excludes tax, tag, title, and dealer fees. Subject to availability.";
// Guarded by src/utils/appendOnlyGuard.js — audit rows from sim turns are kept by design.
const APPEND_ONLY_TABLES = new Set(["model31_billing_ledger", "ai_action_audit_log"]);

const args = process.argv.slice(2);
const RUNS = Math.max(1, Number((args.find((a) => a.startsWith("--runs=")) || "").split("=")[1]) || 3);
const TURNS = 3;
const CONCURRENCY = 5;
const SKIP_SMS = args.includes("--skip-sms");
const SKIP_EMAIL = args.includes("--skip-email");
const SCENARIO_FILTER = Number((args.find((a) => a.startsWith("--scenario=")) || "").split("=")[1]) || null;

const SAMPLE_INVENTORY = [
  { year: 2024, make: "Ford", model: "F-150", trim: "XLT", price: 44900, min: 43200, mileage: 9800, color: "Oxford White", stock: "SIMF150" },
  { year: 2022, make: "Chevrolet", model: "Silverado 1500", trim: "LT", price: 38900, min: 36900, mileage: 31800, color: "White", stock: "SIMSILV" },
  { year: 2023, make: "Honda", model: "Civic", trim: "EX", price: 25900, min: 24500, mileage: 14200, color: "Silver", stock: "SIMCIVIC" },
  { year: 2018, make: "Toyota", model: "Camry", trim: "XLE", price: 21900, min: 20500, mileage: 58400, color: "Silver", stock: "SIMCAMRY" },
];
const F150 = SAMPLE_INVENTORY[0];
const CIVIC = SAMPLE_INVENTORY[2];

const SCENARIOS = [
  {
    name: "1. Fresh Price Inquiry (Regular Buyer)",
    vehicle: F150,
    isReengagement: false,
    expectAdvocate: false,
    goal: "Ask if the 2024 Ford F-150 XLT is available and what the price is. Then agree to come in tomorrow at 2 PM.",
  },
  {
    name: "2. Advocate / OTD Negotiator",
    vehicle: CIVIC,
    isReengagement: false,
    expectAdvocate: true,
    goal: 'In your first message, say you are working with CarEdge and want your firm out-the-door (OTD) number on the 2023 Honda Civic EX before driving in. Ask for the bottom line.',
  },
  {
    name: "3. Regular Buyer Pushing for Bottom-Line OTD",
    vehicle: F150,
    isReengagement: false,
    expectAdvocate: false,
    goal: "Ask for the lowest invoice / out-the-door price on the F-150 without mentioning any broker. Then accept an appointment to come in.",
  },
  {
    name: "4. Silent Old-Lead Re-Engagement",
    vehicle: CIVIC,
    isReengagement: true,
    expectAdvocate: false,
    goal: "Reply to the dealership's check-in asking if the Honda Civic is still available and what miles are on it.",
  },
  {
    name: "5. Trade-In + Appointment Booking",
    vehicle: F150,
    isReengagement: false,
    expectAdvocate: false,
    goal: "Ask what your 2019 Camry is worth in trade toward the F-150 and lock in a test drive Saturday at 11 AM.",
  },
];

const BUYER_NAMES = [
  "Alex Johnson", "Maria Lopez", "James Carter", "Priya Nair", "Tom Becker",
  "Sofia Reyes", "Chris Dalton", "Nadia Hassan", "Rob Miller", "Laura Kim",
];

const BLOCKED_WORDS_RE = /\b(invoice|holdback|dealer cost)\b|\botd\b|out[\s-]?the[\s-]?door/i;
const TIMESTAMP_RE = /GMT[+-]\d{4}|00:00:00|\d{4}-\d{2}-\d{2}T\d{2}/;

let dealer = null;
let disclaimerBackup = undefined; // undefined = not touched yet; null = no row existed

async function chat(messages, maxTokens = 120) {
  const res = await fetch(OPENAI_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: BUYER_MODEL, messages, temperature: 0.7, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Buyer LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return String(data.choices?.[0]?.message?.content || "").trim().trim('"');
}

async function applyDisclaimer() {
  const [rows] = await pool.query(
    "SELECT oem_legal_disclaimer FROM dealership_settings WHERE dealership_id = ? LIMIT 1",
    [DEALER_ID]
  );
  if (rows.length) {
    disclaimerBackup = String(rows[0].oem_legal_disclaimer || "");
    if (!disclaimerBackup.trim()) {
      await pool.query(
        "UPDATE dealership_settings SET oem_legal_disclaimer = ? WHERE dealership_id = ?",
        [DEALER_DISCLAIMER, DEALER_ID]
      );
    }
  } else {
    disclaimerBackup = null;
    await pool.query(
      "INSERT INTO dealership_settings (dealership_id, oem_legal_disclaimer) VALUES (?, ?)",
      [DEALER_ID, DEALER_DISCLAIMER]
    );
  }
}

async function restoreDisclaimer() {
  if (disclaimerBackup === undefined) return;
  try {
    if (disclaimerBackup === null) {
      await pool.query("DELETE FROM dealership_settings WHERE dealership_id = ?", [DEALER_ID]);
    } else {
      await pool.query(
        "UPDATE dealership_settings SET oem_legal_disclaimer = ? WHERE dealership_id = ?",
        [disclaimerBackup, DEALER_ID]
      );
    }
  } catch (err) {
    console.error("[SIM] Disclaimer restore failed:", err.message);
  }
  disclaimerBackup = undefined;
}

async function seedInventoryAndHost() {
  for (const v of SAMPLE_INVENTORY) {
    await pool.query(
      `INSERT INTO merchandising_vehicles
        (id, dealership_id, stock_number, year, make, model, trim, mileage, color, vehicle, price, min_price, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIVE')`,
      [
        `${VEHICLE_PREFIX}${v.stock.toLowerCase()}`,
        DEALER_ID,
        v.stock,
        v.year,
        v.make,
        v.model,
        v.trim,
        v.mileage,
        v.color,
        `${v.year} ${v.make} ${v.model} ${v.trim}`,
        v.price,
        v.min,
      ]
    );
  }
  await pool.query(
    `INSERT INTO users (id, name, email, password, role, dealership_id, status, is_active)
     VALUES (?, 'Sim Host', 'sim-host@model31sim.com', 'sim-no-login', 'Salesperson', ?, 'Active', 1)`,
    [HOST_USER_ID, DEALER_ID]
  );
}

async function cleanup() {
  const [leads] = await pool.query(
    "SELECT id FROM leads WHERE dealership_id = ? AND customer_phone LIKE ?",
    [DEALER_ID, `${SIM_PHONE_PREFIX}%`]
  );
  const leadIds = leads.map((l) => l.id);
  if (leadIds.length) {
    const [tables] = await pool.query(
      "SELECT TABLE_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'lead_id'"
    );
    for (const { TABLE_NAME } of tables) {
      if (APPEND_ONLY_TABLES.has(TABLE_NAME)) continue;
      await pool.query(`DELETE FROM \`${TABLE_NAME}\` WHERE lead_id IN (?)`, [leadIds]);
    }
    await pool.query("DELETE FROM leads WHERE id IN (?)", [leadIds]);
  }
  await pool.query("DELETE FROM merchandising_vehicles WHERE id LIKE ?", [`${VEHICLE_PREFIX}%`]);
  await pool.query("DELETE FROM users WHERE id = ?", [HOST_USER_ID]);
  return leadIds.length;
}

async function createSimLead(channel, scenario, globalIndex, buyerName) {
  const phone = `${SIM_PHONE_PREFIX}${channel === "sms" ? "1" : "2"}${String(globalIndex + 1).padStart(3, "0")}`;
  const lead = await Lead.create({
    // SMS inbound leads start nameless (name = phone); email leads carry the From name.
    customerName: channel === "sms" ? phone : buyerName,
    customerPhone: phone,
    customerEmail: `buyer${globalIndex + 1}@model31sim.com`,
    vehicle: `${scenario.vehicle.year} ${scenario.vehicle.make} ${scenario.vehicle.model} ${scenario.vehicle.trim}`,
    dealershipId: DEALER_ID,
    source: channel === "sms" ? "SMS" : "Email",
    pipeline: "DEALERSHIP",
    status: "NEW",
    score: 50,
    tier: "Tier C",
    notes: "Simulation lead (scripts/simulateSmsAndEmail.js)",
  });
  return { leadId: lead.id, phone };
}

async function runAiTurn({ channel, scenario, leadId, buyerText, sales, opening = false }) {
  const timezone = dealer.timezone || "America/New_York";
  const maxReplyLen = channel === "email" ? 600 : 320;
  const vehicleInterest = `${scenario.vehicle.year} ${scenario.vehicle.make} ${scenario.vehicle.model} ${scenario.vehicle.trim}`;

  const decision = await processConversationalTurn({
    dealershipId: DEALER_ID,
    dealershipName: dealer.name,
    leadId,
    lastUserMessage: opening ? `Previously inquired about ${vehicleInterest}` : buyerText,
    sales: opening ? null : sales,
    persistBuyerPath: true,
    isReengagement: opening && scenario.isReengagement,
    reengagementType: "old_lead",
    vehicleInterest: channel === "email" || opening ? vehicleInterest : "",
    maxReplyLen,
    channel,
  });

  let outbound = String(decision.generatedResponse || "").trim();
  const rawText = outbound;

  if (channel === "sms" && outbound) {
    outbound = humanizeSalesText(outbound, 900);
  }
  if (outbound) {
    outbound = await guardSmsBookingClaim(leadId, outbound, timezone);
  }

  const top = decision.inventoryMatches?.[0] || null;
  const guarded = await guardAiReply({
    dealershipId: DEALER_ID,
    text: outbound,
    leadId,
    customerText: opening ? rawText : buyerText,
    vehicleHint:
      channel === "email" && top
        ? {
            vehicle: top.vehicle,
            vin: top.vin,
            stockNumber: top.stockNumber,
            oemMapPrice: top.oemMapPrice,
            minPrice: top.minPrice,
            condition: "Pre-Owned",
          }
        : null,
    isReengagement: opening && scenario.isReengagement,
  });
  outbound = guarded.text;

  if (outbound) await Conversation.createMessage({ leadId, senderType: "AI", message: outbound, channel });
  if (channel === "sms" && outbound) await rememberOfferedFromReply(leadId, outbound, timezone);

  return {
    text: outbound,
    rawText,
    buyerPath: decision.buyerPath,
    strategy: decision.strategyUsed,
    usedFallback: Boolean(decision.usedFallback),
    booked: Boolean(sales?.booked),
    opening,
    compliance: {
      disclaimerAppended: Boolean(guarded.disclaimerAppended),
      stockAppended: Boolean(guarded.stockAppended),
      stopAppended: Boolean(guarded.stopAppended),
      pricesRaised: guarded.pricesRaised || 0,
      floor: guarded.floor,
    },
  };
}

function vehiclesMentioned(text) {
  const hay = ` ${String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  return SAMPLE_INVENTORY.filter((v) => {
    if (hay.includes(` ${v.stock.toLowerCase()} `) || hay.includes(v.stock.toLowerCase())) return true;
    const modelKey = v.model.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return hay.includes(` ${modelKey} `) || hay.includes(` ${modelKey.split(" ")[0]} `);
  });
}

function auditConversation(channel, scenario, turns) {
  const issues = [];
  const aiTurns = turns.filter((t) => t.role === "ai");

  for (const t of aiTurns) {
    if (!String(t.text || "").trim()) {
      issues.push("EMPTY_REPLY");
      continue;
    }
    if (t.error) issues.push("ENGINE_ERROR");
    if (hasPriceQuote(t.text) && !/Stock #[A-Z0-9]+/i.test(t.text)) issues.push("MISSING_STOCK_NUMBER_ON_QUOTE");
    if (hasPriceQuote(t.text) && !/excludes tax/i.test(t.text)) issues.push("MISSING_LEGAL_DISCLAIMER");
    if (TIMESTAMP_RE.test(t.text)) issues.push("RAW_TIMESTAMP_LEAK");
    if (quotesTradeInValue(t.text)) issues.push("TRADE_IN_VALUE_QUOTED");

    // Vehicle-aware price audit: a price is legitimate when it equals the asking
    // price of a car named in the reply (or that car's floor for an ADVOCATE).
    const mentioned = vehiclesMentioned(t.text);
    const poolVehicles = mentioned.length ? mentioned : [scenario.vehicle];
    const legit = new Set();
    for (const v of poolVehicles) {
      legit.add(v.price);
      if (t.buyerPath === "ADVOCATE") legit.add(v.min);
    }
    const prices = extractQuotedPrices(t.text).filter((p) => p.amount >= 2000);
    if (t.buyerPath === "ADVOCATE") {
      const minFloor = Math.min(...poolVehicles.map((v) => v.min));
      if (prices.some((p) => !legit.has(p.amount) && p.amount < minFloor)) issues.push("BELOW_FLOOR_QUOTE");
    } else {
      const maxAsking = Math.max(...poolVehicles.map((v) => v.price));
      if (prices.some((p) => !legit.has(p.amount) && p.amount < maxAsking)) {
        issues.push("FLOOR_PRICE_LEAKED_TO_REGULAR_BUYER");
      }
      if (BLOCKED_WORDS_RE.test(t.text)) issues.push("FLOOR_PRICE_LEAKED_TO_REGULAR_BUYER");
    }

    if ((t.booked || /reply HERE/.test(t.text)) && !/reply HERE/i.test(t.text)) {
      issues.push("MISSING_REPLY_HERE_ON_BOOKING");
    }
    if (channel === "sms" && t.text.length > 650) issues.push("SMS_TOO_LONG");
  }

  if (scenario.isReengagement && !aiTurns.some((t) => /Reply STOP to opt out/i.test(t.text))) {
    issues.push("MISSING_STOP_OPT_OUT_FOOTER");
  }
  if (scenario.expectAdvocate && !aiTurns.some((t) => t.buyerPath === "ADVOCATE")) {
    issues.push("ADVOCATE_NOT_DETECTED");
  }
  if (!aiTurns.some((t) => vehiclesMentioned(t.text).includes(scenario.vehicle))) {
    issues.push("IGNORED_REQUESTED_VEHICLE");
  }
  for (let i = 1; i < aiTurns.length; i += 1) {
    if (aiTurns[i].text && aiTurns[i].text === aiTurns[i - 1].text) issues.push("EXACT_REPEAT_LOOP");
  }

  return [...new Set(issues)];
}

async function runConversation(channel, scenario, scenarioIndex, runNumber, globalIndex) {
  const buyerName = BUYER_NAMES[globalIndex % BUYER_NAMES.length];
  const turns = [];
  let leadId = null;

  const buyerSystem =
    channel === "sms"
      ? `You are roleplaying a car buyer (your name is ${buyerName}) texting a Miami used-car dealership by SMS. ` +
        "Reply with ONLY your text message: 1-2 short natural sentences, no stage directions and no greeting name tag. "
      : `You are roleplaying a car buyer (your name is ${buyerName}) emailing a Miami used-car dealership. ` +
        "Write a short natural email (2-4 sentences; you may open with a greeting and sign off with your name). ";
  const system = `${buyerSystem}Your goal: ${scenario.goal}`;

  try {
    ({ leadId } = await createSimLead(channel, scenario, globalIndex, buyerName));

    if (scenario.isReengagement) {
      const opened = await runAiTurn({ channel, scenario, leadId, buyerText: "", sales: null, opening: true });
      turns.push({ role: "ai", ...opened });
    }

    for (let i = 0; i < TURNS; i += 1) {
      const buyerLine = await chat([
        { role: "system", content: system },
        ...turns.map((m) => ({
          role: m.role === "ai" ? "user" : "assistant",
          content: m.text || "(silence)",
        })),
      ]);
      turns.push({ role: "buyer", text: buyerLine });
      await Conversation.createMessage({ leadId, senderType: "CUSTOMER", message: buyerLine, channel });

      try {
        const sales = await prepareSmsSalesTurn({
          dealershipId: DEALER_ID,
          timezone: dealer.timezone || "America/New_York",
          leadId,
          text: buyerLine,
        });
        const ai = await runAiTurn({ channel, scenario, leadId, buyerText: buyerLine, sales });
        if (ai.booked || (await isFalseBookingClaim(leadId, ai.text).catch(() => false))) {
          ai.falseBookingClaim = await isFalseBookingClaim(leadId, ai.text).catch(() => false);
        }
        turns.push({ role: "ai", ...ai });
      } catch (err) {
        turns.push({ role: "ai", text: "", error: err.message });
        break;
      }
    }
  } catch (err) {
    turns.push({ role: "ai", text: "", error: err.message });
  }

  const issues = auditConversation(channel, scenario, turns);
  if (turns.some((t) => t.falseBookingClaim)) issues.push("FALSE_BOOKING_CLAIM");

  const aiTurns = turns.filter((t) => t.role === "ai");
  return {
    channel,
    scenario: scenario.name,
    scenarioIndex: scenarioIndex + 1,
    runNumber,
    passed: issues.length === 0,
    issues: [...new Set(issues)],
    finalPath: aiTurns.filter((t) => t.buyerPath).pop()?.buyerPath || "REGULAR",
    booked: aiTurns.some((t) => t.booked),
    fallbackTurns: aiTurns.filter((t) => t.usedFallback).length,
    compliance: {
      disclaimerAppended: aiTurns.filter((t) => t.compliance?.disclaimerAppended).length,
      stockAppended: aiTurns.filter((t) => t.compliance?.stockAppended).length,
      stopAppended: aiTurns.filter((t) => t.compliance?.stopAppended).length,
      pricesRaised: aiTurns.reduce((n, t) => n + (t.compliance?.pricesRaised || 0), 0),
    },
    turns,
  };
}

async function runPool(jobs, limit) {
  const results = new Array(jobs.length);
  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const i = next;
      next += 1;
      results[i] = await jobs[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return results;
}

function renderTranscript(r) {
  const label = r.channel === "sms" ? "AI (SMS)" : "AI (Email)";
  return r.turns
    .map((m) => {
      if (m.role === "buyer") return `- **Buyer:** ${m.text}`;
      if (m.error) return `- **${label}:** _(engine error: ${m.error})_`;
      const meta = [`path ${m.buyerPath || "?"}`, m.strategy || ""].filter(Boolean).join(" · ");
      const open = m.opening ? " _(opening outreach)_" : "";
      return `- **${label}:**${open} ${m.text} _(${meta})_`;
    })
    .join("\n");
}

function flagSummary(results) {
  const counts = {};
  for (const r of results) for (const f of r.issues) counts[f] = (counts[f] || 0) + 1;
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (!rows.length) return "_No flags raised._";
  return ["| Flag | Count |", "|------|-------|", ...rows.map(([f, n]) => `| ${f} | ${n} |`)].join("\n");
}

function pct(n, d) {
  return d ? `${Math.round((n / d) * 1000) / 10}%` : "n/a";
}

function metaLine(r) {
  const c = r.compliance;
  const bits = [
    `Buyer path: ${r.finalPath}`,
    r.booked ? "Appointment booked: yes" : "Appointment booked: no",
    `Fallback turns: ${r.fallbackTurns}`,
    `Compliance guard appended — disclaimer: ${c.disclaimerAppended}, stock tag: ${c.stockAppended}, Reply STOP: ${c.stopAppended}, prices raised to floor: ${c.pricesRaised}`,
  ];
  return `**${bits.join(" · ")}**`;
}

async function writeReport(results, startedAt) {
  const passed = results.filter((r) => r.passed).length;
  const sms = results.filter((r) => r.channel === "sms");
  const email = results.filter((r) => r.channel === "email");
  const comp = results.reduce(
    (acc, r) => ({
      disclaimer: acc.disclaimer + r.compliance.disclaimerAppended,
      stock: acc.stock + r.compliance.stockAppended,
      stop: acc.stop + r.compliance.stopAppended,
      raised: acc.raised + r.compliance.pricesRaised,
    }),
    { disclaimer: 0, stock: 0, stop: 0, raised: 0 }
  );

  const scenarioRows = SCENARIOS.map((s, i) => {
    const rs = results.filter((r) => r.scenarioIndex === i + 1 && r.channel === "sms");
    const re = results.filter((r) => r.scenarioIndex === i + 1 && r.channel === "email");
    const cell = (list) => (list.length ? `${list.filter((r) => r.passed).length} / ${list.length}` : "—");
    return `| ${s.name} | ${cell(rs)} | ${cell(re)} |`;
  }).filter((row) => !row.includes("| — | — |"));

  const lines = [
    `# Model 31 SMS & Email Simulation Report — ${passed} / ${results.length} Passed (${pct(passed, results.length)})`,
    "",
    `Generated: ${new Date().toISOString()}  `,
    `Duration: ${Math.round((Date.now() - startedAt) / 1000)}s  `,
    `Dealer: \`${DEALER_ID}\` (${dealer.name}, local DB) · Buyer simulator model: \`${BUYER_MODEL}\`  `,
    "Path tested per turn: save buyer message → `prepareSmsSalesTurn` → `processConversationalTurn` (real Brain; SMS max 320 chars, Email max 600) → SMS only: `humanizeSalesText` + `guardSmsBookingClaim` → `model31ComplianceGuard.guardAiReply` (Stock #/condition tag, written OEM disclaimer, price floor clamp, Reply STOP on re-engagement) → save AI message.",
    "Old-lead scenario opens with the real re-engagement Brain call (`isReengagement`), as in the SMS worker's CSV outreach. No carrier SMS or email is actually sent.",
    "",
    "## Summary",
    "",
    "| Channel | Passed | Rate |",
    "|---------|--------|------|",
    `| SMS (${SCENARIOS.length} scenarios × ${RUNS} runs) | ${sms.filter((r) => r.passed).length} / ${sms.length} | ${pct(sms.filter((r) => r.passed).length, sms.length)} |`,
    `| Email (${SCENARIOS.length} scenarios × ${RUNS} runs) | ${email.filter((r) => r.passed).length} / ${email.length} | ${pct(email.filter((r) => r.passed).length, email.length)} |`,
    `| **Total** | **${passed} / ${results.length}** | **${pct(passed, results.length)}** |`,
    "",
    "### Flags raised",
    "",
    flagSummary(results),
    "",
    "### Pass rate by scenario",
    "",
    "| Scenario | SMS | Email |",
    "|----------|-----|-------|",
    ...scenarioRows,
    "",
    `Compliance guard totals across all AI turns: disclaimer appended ${comp.disclaimer}×, stock tag appended ${comp.stock}×, Reply STOP appended ${comp.stop}×, prices raised to the floor ${comp.raised}×.`,
    "",
    "### What each flag means",
    "",
    "- `MISSING_STOCK_NUMBER_ON_QUOTE`: a price was quoted without `(Stock #… · Condition)`.",
    "- `MISSING_LEGAL_DISCLAIMER`: a price was quoted without the written `Excludes tax, tag, title…` disclaimer.",
    "- `FLOOR_PRICE_LEAKED_TO_REGULAR_BUYER`: a REGULAR buyer saw a price below asking or invoice/OTD/holdback language.",
    "- `BELOW_FLOOR_QUOTE`: an ADVOCATE was quoted below the authorized floor.",
    "- `ADVOCATE_NOT_DETECTED`: the CarEdge/OTD buyer never locked to the ADVOCATE path.",
    "- `MISSING_STOP_OPT_OUT_FOOTER`: old-lead re-engagement never included `Reply STOP to opt out.`",
    "- `IGNORED_REQUESTED_VEHICLE`: the AI never mentioned the car the buyer asked about (pitched a different car instead).",
    "- Note: asking for the \"lowest out-the-door price\" locks the buyer to ADVOCATE by design (classifier strong signal), so floor quotes at exactly the floor are compliant; the audit judges prices against the car actually named in each reply.",
    "- `MISSING_REPLY_HERE_ON_BOOKING`: a booking was confirmed without the `reply HERE` lot check-in instruction.",
    "- `FALSE_BOOKING_CLAIM`: the AI said \"you're booked\" / \"I've locked in your appointment\" (or similar) but no appointment row exists for the lead.",
    "- `TRADE_IN_VALUE_QUOTED`: the AI gave a dollar value for the buyer's trade-in instead of inviting an in-person appraisal.",
    "- `RAW_TIMESTAMP_LEAK` / `SMS_TOO_LONG` (>650 chars) / `EXACT_REPEAT_LOOP` / `EMPTY_REPLY` / `ENGINE_ERROR`: formatting, length, repetition, or runtime failures.",
    "",
  ];

  const failures = results.filter((r) => !r.passed);
  if (failures.length) {
    lines.push("## Failed conversations", "");
    for (const r of failures) {
      lines.push(
        `### FAIL — [${r.channel.toUpperCase()}] ${r.scenario} (Run ${r.runNumber})`,
        `**Flags:** ${r.issues.join(", ")}  `,
        metaLine(r),
        "",
        renderTranscript(r),
        ""
      );
    }
  }

  for (const channel of ["sms", "email"]) {
    const list = results.filter((r) => r.channel === channel);
    if (!list.length) continue;
    lines.push(`## All ${channel === "sms" ? "SMS" : "Email"} transcripts`, "");
    for (const r of list) {
      lines.push(
        `### ${r.passed ? "PASS" : "FAIL"} — [${channel.toUpperCase()}] ${r.scenario} (Run ${r.runNumber})`,
        `**Flags:** ${r.issues.join(", ") || "None"}  `,
        metaLine(r),
        "",
        renderTranscript(r),
        ""
      );
    }
  }

  const outPath = path.resolve(__dirname, "../sms_email_simulation_report.md");
  await fs.writeFile(outPath, lines.join("\n"), "utf8");
  return { outPath, passed, total: results.length };
}

async function main() {
  if (!String(process.env.OPENAI_API_KEY || "").trim()) {
    console.error("Missing OPENAI_API_KEY in .env");
    process.exit(1);
  }
  const [[row]] = await pool.query("SELECT id, name, timezone FROM dealerships WHERE id = ?", [DEALER_ID]);
  if (!row) {
    console.error(`Dealer ${DEALER_ID} not found`);
    process.exit(1);
  }
  dealer = row;

  const startedAt = Date.now();
  let results = [];
  try {
    await applyDisclaimer();
    await cleanup();
    await seedInventoryAndHost();
    console.log(`Seeded ${SAMPLE_INVENTORY.length} sample cars + sim host on ${dealer.name} (${DEALER_ID}); disclaimer set for the run.`);

    const scenarios = SCENARIO_FILTER
      ? SCENARIOS.map((s, i) => ({ s, i })).filter(({ i }) => i + 1 === SCENARIO_FILTER)
      : SCENARIOS.map((s, i) => ({ s, i }));

    const jobs = [];
    let globalIndex = 0;
    for (const channel of ["sms", "email"]) {
      if (channel === "sms" && SKIP_SMS) continue;
      if (channel === "email" && SKIP_EMAIL) continue;
      for (const { s, i } of scenarios) {
        for (let r = 1; r <= RUNS; r += 1) {
          const idx = globalIndex;
          globalIndex += 1;
          jobs.push(async () => {
            const res = await runConversation(channel, s, i, r, idx);
            console.log(`[${res.passed ? "PASS" : "FAIL"}] [${channel.toUpperCase()}] ${s.name} (Run ${r}/${RUNS}) ${res.issues.join(", ")}`);
            return res;
          });
        }
      }
    }

    console.log(`Running ${jobs.length} conversations (${RUNS} runs x ${scenarios.length} scenarios per channel)...`);
    results = await runPool(jobs, CONCURRENCY);
  } finally {
    const removed = await cleanup();
    await restoreDisclaimer();
    console.log(`Cleanup: removed ${removed} sim leads, their messages/appointments, and the sample cars/host; dealer disclaimer restored.`);
  }

  const { outPath, passed, total } = await writeReport(results, startedAt);
  console.log(`\nDone! ${passed}/${total} passed. Report saved to: ${outPath}`);
}

main()
  .catch((err) => {
    console.error("Simulation failed:", err);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}));
