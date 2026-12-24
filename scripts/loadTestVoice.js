/**
 * Voice load test — LOCAL ONLY. Runs N calls at the same time through the real voice path
 * (voiceEngine.startCall + voiceEngine.handleTurn, real Brain + OpenAI) and reports turn times.
 *
 *   node scripts/loadTestVoice.js              (15 calls at once, 4 caller turns each)
 *   node scripts/loadTestVoice.js --calls=5    (smaller run)
 *
 * Refuses to run unless DB_HOST is localhost. Seeds 4 sample cars on the Drive Us demo dealer;
 * every lead, call, message and car it creates is deleted at the end. Staff/buyer SMS alerts are
 * stubbed out. Timing is reported only — slow turns are listed, never blocked.
 * Writes load_test_report.md.
 */
require("dotenv").config({ quiet: true });

const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
if (!LOCAL_HOSTS.has(String(process.env.DB_HOST || "").trim().toLowerCase())) {
  console.error(`Load test is local only. DB_HOST is "${process.env.DB_HOST || ""}" — refusing to run.`);
  process.exit(1);
}

const transferAlert = require("../src/services/voiceTransferAlert");
transferAlert.sendBuyerMissedSms = async () => ({ sent: false, reason: "LOAD_TEST" });
transferAlert.sendCloserCallbackSms = async () => ({ sent: false, reason: "LOAD_TEST" });

const pool = require("../src/config/database");
const voiceEngine = require("../src/services/voiceEngine");

const DEALER_ID = process.env.SIM_DEALER_ID || "dlr_driveus";
const DEALER_LINE = "+13055550000";
const PHONE_PREFIX = "+1305557";
const CALL_PREFIX = "vload_";
const VEHICLE_PREFIX = "mv_load_";
const SLOW_TURN_MS = 3000;
const APPEND_ONLY_TABLES = new Set(["model31_billing_ledger", "ai_action_audit_log"]);
const CARRIERS = ["twilio", "telnyx", "plivo"];

const args = process.argv.slice(2);
const CALLS = Math.max(1, Number((args.find((a) => a.startsWith("--calls=")) || "").split("=")[1]) || 15);

const SAMPLE_INVENTORY = [
  { year: 2024, make: "Ford", model: "F-150", trim: "XLT", price: 44900, min: 42500, mileage: 9800, color: "Oxford White", stock: "LOADF150" },
  { year: 2022, make: "Chevrolet", model: "Silverado 1500", trim: "LT", price: 38900, min: 36900, mileage: 31800, color: "White", stock: "LOADSILV" },
  { year: 2023, make: "Honda", model: "Civic", trim: "EX", price: 25900, min: 24400, mileage: 14200, color: "Silver", stock: "LOADCIVIC" },
  { year: 2018, make: "Toyota", model: "Camry", trim: "XLE", price: 21900, min: 20500, mileage: 58400, color: "Silver", stock: "LOADCAMRY" },
];

// Mix of English, Spanish and switch callers, like a busy Miami afternoon.
const SCRIPTS = [
  ["Hi, do you still have the white F-150?", "How many miles does it have?", "What's the price?", "Can I come tomorrow at 3 PM?"],
  ["Hola, quiero ver la troca Ford F-150", "¿Cuántas millas tiene?", "¿Cuánto cuesta?", "¿Puedo ir mañana a las tres?"],
  ["Tell me about the Honda Civic", "Actually forget the Honda, tell me about the Silverado", "I have a 2019 Accord to trade in", "Saturday at 11 works"],
  ["Hola, busco la Silverado", "Let's speak English now", "What's the monthly payment with zero down?", "Ok, thanks"],
  ["Do you have a Lamborghini Urus?", "Ok what trucks do you have?", "Tell me about the F-150", "Can I test drive it today?"],
];

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

async function seedInventory() {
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
}

async function cleanup() {
  const [leads] = await pool.query(
    "SELECT id FROM leads WHERE dealership_id = ? AND customer_phone LIKE ?",
    [DEALER_ID, `${PHONE_PREFIX}%`]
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
  await pool.query("DELETE FROM voice_calls WHERE id LIKE ?", [`${CALL_PREFIX}%`]);
  await pool.query("DELETE FROM merchandising_vehicles WHERE id LIKE ?", [`${VEHICLE_PREFIX}%`]);
  return leadIds.length;
}

async function timed(fn) {
  const t0 = process.hrtime.bigint();
  try {
    const result = await fn();
    return { ms: Number(process.hrtime.bigint() - t0) / 1e6, result, error: null };
  } catch (err) {
    return { ms: Number(process.hrtime.bigint() - t0) / 1e6, result: null, error: err.message };
  }
}

async function runCall(index) {
  const phone = `${PHONE_PREFIX}${String(index + 1).padStart(4, "0")}`;
  const callId = `${CALL_PREFIX}${index + 1}_${randomUUID().slice(0, 6)}`;
  const carrier = CARRIERS[index % CARRIERS.length];
  const script = SCRIPTS[index % SCRIPTS.length];
  const turns = [];
  const callStart = Date.now();

  const start = await timed(() =>
    voiceEngine.startCall({ callId, dealershipId: DEALER_ID, from: phone, to: DEALER_LINE, carrier })
  );
  turns.push({ step: "greeting", text: "(call start)", ms: start.ms, error: start.error, action: start.result?.action });
  if (!start.error && start.result?.action === "say_listen") {
    for (const line of script) {
      const turn = await timed(() => voiceEngine.handleTurn(callId, line));
      turns.push({
        step: "turn",
        text: line,
        ms: turn.ms,
        error: turn.error,
        action: turn.result?.action,
        language: turn.result?.language,
        reply: turn.result?.say || "",
      });
      if (turn.error || (turn.result?.action && turn.result.action !== "say_listen")) break;
    }
  }
  return { index: index + 1, callId, carrier, phone, totalMs: Date.now() - callStart, turns };
}

async function writeReport(results, wallMs) {
  const allTurns = results.flatMap((r) => r.turns.map((t) => ({ ...t, call: r.index })));
  const callerTurns = allTurns.filter((t) => t.step === "turn" && !t.error);
  const greetings = allTurns.filter((t) => t.step === "greeting" && !t.error);
  const errors = allTurns.filter((t) => t.error);
  const sorted = callerTurns.map((t) => t.ms).sort((a, b) => a - b);
  const gSorted = greetings.map((t) => t.ms).sort((a, b) => a - b);
  const avg = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
  const slow = callerTurns.filter((t) => t.ms > SLOW_TURN_MS).sort((a, b) => b.ms - a.ms);
  const r0 = (n) => Math.round(n);

  const lines = [
    `# Model 31 Voice Load Test — ${CALLS} calls at once (local)`,
    "",
    `Generated: ${new Date().toISOString()}  `,
    `Dealer: \`${DEALER_ID}\` (local DB \`${process.env.DB_NAME}\`) · Wall time for all calls: ${r0(wallMs / 1000)}s  `,
    "Path: `voiceEngine.startCall` → `voiceEngine.handleTurn` (real Brain + OpenAI), all calls started at the same moment. Carrier network and speech-to-text time are not included.",
    "",
    "## Summary",
    "",
    "| Measure | Value |",
    "|---------|-------|",
    `| Calls started | ${results.length} |`,
    `| Caller turns answered | ${callerTurns.length} |`,
    `| Errors | ${errors.length} |`,
    `| Greeting time (p50 / p95 / max) | ${r0(pct(gSorted, 50))} / ${r0(pct(gSorted, 95))} / ${r0(gSorted[gSorted.length - 1] || 0)} ms |`,
    `| Turn time average | ${r0(avg)} ms |`,
    `| Turn time p50 / p95 / max | ${r0(pct(sorted, 50))} / ${r0(pct(sorted, 95))} / ${r0(sorted[sorted.length - 1] || 0)} ms |`,
    `| Turns over ${SLOW_TURN_MS / 1000}s (logged, not blocked) | ${slow.length} |`,
    "",
  ];

  if (errors.length) {
    lines.push("## Errors", "", ...errors.map((t) => `- Call ${t.call}, ${t.step} "${t.text}": ${t.error}`), "");
  }
  if (slow.length) {
    lines.push(
      `## Slowest turns (over ${SLOW_TURN_MS / 1000}s)`,
      "",
      "| Call | Caller said | Time |",
      "|------|-------------|------|",
      ...slow.slice(0, 15).map((t) => `| ${t.call} | ${t.text} | ${r0(t.ms)} ms |`),
      ""
    );
  }

  lines.push("## Per call", "", "| Call | Carrier | Turns | Total | Slowest turn |", "|------|---------|-------|-------|--------------|");
  for (const r of results) {
    const ms = r.turns.filter((t) => t.step === "turn").map((t) => t.ms);
    lines.push(`| ${r.index} | ${r.carrier} | ${ms.length} | ${r0(r.totalMs)} ms | ${r0(ms.length ? Math.max(...ms) : 0)} ms |`);
  }
  lines.push("", "## Transcripts with timings", "");
  for (const r of results) {
    lines.push(`### Call ${r.index} · ${r.carrier}`);
    for (const t of r.turns) {
      if (t.step === "greeting") {
        lines.push(`- _Greeting_ — ${r0(t.ms)} ms${t.error ? ` — ERROR: ${t.error}` : ""}`);
      } else {
        const lang = t.language === "es" ? " _[es]_" : "";
        lines.push(`- **Caller:** ${t.text}`, `  - **AI** (${r0(t.ms)} ms)${lang}: ${t.error ? `ERROR: ${t.error}` : t.reply}`);
      }
    }
    lines.push("");
  }

  const outPath = path.resolve(__dirname, "../load_test_report.md");
  await fs.writeFile(outPath, lines.join("\n"), "utf8");
  return { outPath, p50: r0(pct(sorted, 50)), p95: r0(pct(sorted, 95)), max: r0(sorted[sorted.length - 1] || 0), errors: errors.length, slow: slow.length };
}

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    console.error("Missing OPENAI_API_KEY in .env");
    process.exit(1);
  }
  const [[dealer]] = await pool.query("SELECT id, name FROM dealerships WHERE id = ?", [DEALER_ID]);
  if (!dealer) {
    console.error(`Dealer ${DEALER_ID} not found`);
    process.exit(1);
  }

  await cleanup();
  await seedInventory();
  console.log(`Seeded ${SAMPLE_INVENTORY.length} sample cars on ${dealer.name}. Starting ${CALLS} calls at once...`);

  let results = [];
  const wallStart = Date.now();
  try {
    results = await Promise.all(Array.from({ length: CALLS }, (_, i) => runCall(i)));
  } finally {
    const removed = await cleanup();
    console.log(`Cleanup: removed ${removed} load-test leads, their calls/messages, and the sample cars.`);
  }
  const wallMs = Date.now() - wallStart;

  const summary = await writeReport(results, wallMs);
  console.log(
    `\nDone! ${CALLS} calls in ${Math.round(wallMs / 1000)}s · turn p50 ${summary.p50} ms · p95 ${summary.p95} ms · max ${summary.max} ms · ` +
      `${summary.slow} slow turns · ${summary.errors} errors. Report: ${summary.outPath}`
  );
}

main()
  .catch((err) => {
    console.error("Load test failed:", err);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}));
