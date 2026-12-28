/**
 * Routing and database test for the voice webhook.
 *
 *   node scripts/testVoiceRouting.js            run the 4 scenarios + SQL checks, write routing_db_test_report.md
 *   node scripts/testVoiceRouting.js --cleanup  remove the test caller and its test data
 *
 * The test caller +15550109901 is kept after the run so the frontend can check the Inbox.
 * Texts are captured instead of sent and transfers dial a fake staff number.
 */
require("dotenv").config({ quiet: true });

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const realFetch = global.fetch;
global.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url || String(input));
  if (!["api.openai.com", "localhost", "127.0.0.1"].includes(url.hostname)) {
    return Promise.reject(new Error(`Blocked outbound request to ${url.hostname}`));
  }
  return realFetch(input, init);
};

const sentTexts = [];
const carrier = require("../src/services/smsCarrierService");
carrier.sendSms = async (_account, { to, body }) => {
  sentTexts.push({ to, body });
  return { id: "captured" };
};

let clock = null;
const answerMode = require("../src/services/voiceAnswerMode");
const realWithin = answerMode.isWithinBusinessHours;
const realNextOpen = answerMode.nextOpeningInfo;
answerMode.isWithinBusinessHours = (dealer, date) => realWithin(dealer, clock || date);
answerMode.nextOpeningInfo = (dealer, date) => realNextOpen(dealer, clock || date);
const tcpa = require("../src/services/tcpaConsentGuard");
const realGuard = tcpa.tcpaConsentGuard;
tcpa.tcpaConsentGuard = (opts = {}) => realGuard({ ...opts, now: clock || opts.now || new Date() });
const dealerHours = require("../src/services/dealerHours");
const realHoursAnswer = dealerHours.storeHoursAnswer;
dealerHours.storeHoursAnswer = (hours, tz, lang, now, asked) => realHoursAnswer(hours, tz, lang, clock || now, asked);

const express = require("express");
const pool = require("../src/config/database");
const inbound = require("../src/services/voiceInboundService");
const { encryptToken } = require("../src/utils/tokenCrypto");
const { loadDealerHours, dayWindow, describeHours, slotWithinDealerHours } = dealerHours;
const { partsInZone, zonedToUtc } = require("../src/utils/dealerClock");
const { parseBookingMemory } = require("../src/services/voiceAppointmentService");

const DEALER_ID = "dlr_driveus";
const CALLER = "+15550109901";
const FAKE_STAFF = "+19545550100";
const CALL_PREFIX = "whsim_route_";
const CAR_PREFIX = "mv_route_";
const HOST_ID = "usr_route_host";
const APPEND_ONLY_TABLES = new Set(["model31_billing_ledger", "ai_action_audit_log"]);
const BACKUP_FILE = path.join(os.tmpdir(), "model31_route_dealer_backup.json");
const REPORT = path.resolve(__dirname, "../routing_db_test_report.md");

const CARS = [
  [2024, "Ford", "F-150", "XLT", 44900, 9800, "Oxford White"],
  [2022, "Chevrolet", "Silverado 1500", "LT", 38900, 31800, "White"],
  [2023, "Honda", "Civic", "EX", 25900, 14200, "Silver"],
];

const q = async (sql, params = []) => (await pool.query(sql, params))[0];

// ---------------------------------------------------------------- cleanup
async function cleanup() {
  const leads = await q("SELECT id FROM leads WHERE dealership_id = ? AND customer_phone = ?", [DEALER_ID, CALLER]);
  const ids = leads.map((l) => l.id);
  if (ids.length) {
    const tables = await q(
      "SELECT TABLE_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'lead_id'"
    );
    for (const { TABLE_NAME } of tables) {
      if (APPEND_ONLY_TABLES.has(TABLE_NAME)) continue;
      await q(`DELETE FROM \`${TABLE_NAME}\` WHERE lead_id IN (?)`, [ids]);
    }
    await q("DELETE FROM leads WHERE id IN (?)", [ids]);
  }
  await q("DELETE FROM voice_calls WHERE id LIKE 'whsim\\_route\\_%'");
  await q("DELETE FROM human_takeovers WHERE buyer_phone = ?", [CALLER]);
  await q("DELETE FROM verified_showroom_visits WHERE customer_phone = ?", [CALLER]);
  await q("DELETE FROM sms_block_log WHERE phone = ?", [CALLER]);
  await q("DELETE FROM appointments WHERE salesperson_id = ?", [HOST_ID]);
  await q("DELETE FROM merchandising_vehicles WHERE id LIKE 'mv\\_route\\_%'");
  await q("DELETE FROM users WHERE id = ?", [HOST_ID]);
  return ids.length;
}

// ---------------------------------------------------------------- dealer setup
const DEALER_FIELDS = [
  "sms_provider", "sms_auth_token", "sms_status", "sms_a2p_status", "voice_answer_mode", "voice_test_mode",
  "voice_test_transfer_phone", "senior_closer_mobile", "voice_staff_ring_phones", "voice_bdc_phones",
  "sms_manager_mobile", "sales_alert_phones", "voice_transfer_target",
];

async function restoreDealer() {
  if (!fs.existsSync(BACKUP_FILE)) return;
  const saved = JSON.parse(fs.readFileSync(BACKUP_FILE, "utf8"));
  await q(`UPDATE dealerships SET ${DEALER_FIELDS.map((f) => `${f} = ?`).join(", ")} WHERE id = ?`,
    [...DEALER_FIELDS.map((f) => saved[f]), DEALER_ID]);
  fs.unlinkSync(BACKUP_FILE);
}

let TOKEN = "";
let TO = "";
let BASE = "";

async function prepareDealer() {
  await restoreDealer();
  const [d] = await q(`SELECT sms_phone_number, ${DEALER_FIELDS.join(", ")} FROM dealerships WHERE id = ?`, [DEALER_ID]);
  if (!d?.sms_phone_number) throw new Error(`${DEALER_ID} has no phone number`);
  TO = d.sms_phone_number;
  fs.writeFileSync(BACKUP_FILE, JSON.stringify(d));
  TOKEN = crypto.randomBytes(16).toString("hex");
  const staff = JSON.stringify([FAKE_STAFF]);
  const next = {
    sms_provider: "twilio", sms_auth_token: encryptToken(TOKEN), sms_status: "CONNECTED", sms_a2p_status: "registered",
    voice_answer_mode: "all", voice_test_mode: 0, voice_test_transfer_phone: null, senior_closer_mobile: FAKE_STAFF,
    voice_staff_ring_phones: staff, voice_bdc_phones: staff, sms_manager_mobile: FAKE_STAFF, sales_alert_phones: staff,
    voice_transfer_target: "senior_closer",
  };
  await q(`UPDATE dealerships SET ${DEALER_FIELDS.map((f) => `${f} = ?`).join(", ")} WHERE id = ?`,
    [...DEALER_FIELDS.map((f) => next[f]), DEALER_ID]);
}

async function seed() {
  const [live] = await q("SELECT COUNT(*) AS n FROM merchandising_vehicles WHERE dealership_id = ? AND status = 'LIVE'", [DEALER_ID]);
  if (!Number(live.n)) {
    for (const [i, [year, make, model, trim, price, mileage, color]] of CARS.entries()) {
      await q(
        `INSERT INTO merchandising_vehicles
          (id, dealership_id, stock_number, year, make, model, trim, mileage, color, vehicle, price, min_price, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIVE')`,
        [`${CAR_PREFIX}${i + 1}`, DEALER_ID, `RT${i + 1}`, year, make, model, trim, mileage, color,
          `${year} ${make} ${model} ${trim}`, price, price - 1500]
      );
    }
  }
  const [users] = await q("SELECT COUNT(*) AS n FROM users WHERE dealership_id = ?", [DEALER_ID]);
  if (!Number(users.n)) {
    await q(
      `INSERT INTO users (id, name, email, password, role, dealership_id, status)
       VALUES (?, 'Routing Test Host', 'route-host@example.invalid', ?, 'Salesperson', ?, 'Active')`,
      [HOST_ID, crypto.randomBytes(24).toString("hex"), DEALER_ID]
    );
  }
}

// ---------------------------------------------------------------- webhook client
function startServer() {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const wrap = (handler) => (req, res) =>
    handler(req)
      .then((r) => res.status(r.status).type(r.type).send(r.body))
      .catch((err) => res.status(500).type("text/plain").send(err.message));
  app.post("/webhook/voice/:carrier/incoming", wrap(inbound.handleIncoming));
  app.post("/webhook/voice/:carrier/turn", wrap(inbound.handleTurnWebhook));
  app.post("/webhook/voice/:carrier/status", wrap(inbound.handleStatus));
  app.post("/webhook/voice/:carrier/dial-result", wrap(inbound.handleDialResultWebhook));
  app.post("/webhook/voice/:carrier/whisper", wrap(inbound.handleWhisper));
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      BASE = `http://127.0.0.1:${server.address().port}`;
      resolve(server);
    });
    server.on("error", reject);
  });
}

function sign(url, params) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  return crypto.createHmac("sha1", TOKEN).update(data, "utf8").digest("base64");
}

const unescapeXml = (s) =>
  s.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function post(route, params) {
  const url = `${BASE}/webhook/voice/twilio/${route}`;
  const res = await realFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": sign(url, params) },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(60000),
  });
  const xml = await res.text();
  if (res.status !== 200) throw new Error(`${route} HTTP ${res.status}: ${xml.slice(0, 120)}`);
  const say = [...xml.matchAll(/<Say\b[^>]*>([\s\S]*?)<\/Say>/gi)]
    .map((m) => unescapeXml(m[1].replace(/<[^>]+>/g, "")).trim()).join(" ");
  const action = /<Dial\b/.test(xml) ? "dial" : /<Hangup/.test(xml) ? "hangup" : /<Gather\b/.test(xml) ? "listen" : "none";
  const dialed = [...xml.matchAll(/<Number\b[^>]*>([^<]+)<\/Number>/g)].map((m) => m[1]);
  return { say, action, dialed, xml };
}

const spokenByCall = new Map();

function newCall(name, log) {
  const id = `${CALL_PREFIX}${name}_${crypto.randomUUID().slice(0, 6)}`;
  const base = { CallSid: id, From: CALLER, To: TO };
  const cid = encodeURIComponent(id);
  const turns = [];
  spokenByCall.set(id, turns);
  const record = (route, r) => {
    if (r.say && r.action !== "hangup") turns.push({ sender: "AI", text: r.say });
    const extra = r.action === "dial" ? ` _(Dial ${r.dialed.join(", ")})_` : r.action === "hangup" ? " _(Hangup)_" : "";
    log.push(`- **AI** \`${route}\`: ${r.say || "(no speech)"}${extra}`);
    return r;
  };
  return {
    id,
    start: async () => record("incoming", await post("incoming", { ...base, CallStatus: "ringing", Direction: "inbound" })),
    say: async (text) => {
      log.push(`- **Caller:** ${text}`);
      turns.push({ sender: "CUSTOMER", text });
      return record("turn", await post(`turn?callId=${cid}`, { ...base, SpeechResult: text, Confidence: "0.93" }));
    },
    dial: async (status) => {
      log.push(`- _Webhook: DialCallStatus=${status}_`);
      return record("dial-result", await post(`dial-result?callId=${cid}`, { ...base, DialCallStatus: status }));
    },
    whisper: async () => post(`whisper?callId=${cid}`, { ...base }),
    end: () => post("status", { ...base, CallStatus: "completed", CallDuration: "75" }),
    row: async () => (await q("SELECT * FROM voice_calls WHERE id = ?", [id]))[0],
  };
}

// ---------------------------------------------------------------- clock helpers
function clockFor(hours, tz, open) {
  const p = partsInZone(new Date(), tz);
  for (let step = 0; step < 8; step += 1) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + step));
    const w = dayWindow(hours, d.getUTCDay());
    if (!w) continue;
    const mins = open ? Math.min(w.open + 120, w.close - 30) : Math.min(w.close + 90, 23 * 60);
    return zonedToUtc(tz, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), Math.floor(mins / 60), mins % 60);
  }
  throw new Error("No open day in dealer hours");
}

function bookingSlot(hours, tz) {
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const p = partsInZone(new Date(), tz);
  for (let step = 2; step < 9; step += 1) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + step));
    const w = dayWindow(hours, d.getUTCDay());
    if (!w) continue;
    const mins = Math.min(w.open + 180, w.close - 30);
    const h = Math.floor(mins / 60);
    const time = `${h % 12 || 12}:${String(mins % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
    return { spoken: `${days[d.getUTCDay()]} at ${time}`, time, date: d.toISOString().slice(0, 10) };
  }
  throw new Error("No booking day");
}

const fmtClock = (d, tz) =>
  new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", hour: "numeric", minute: "2-digit" }).format(d);

// ---------------------------------------------------------------- scenarios
async function scenario(title, when, tz, body) {
  const log = [];
  const checks = [];
  const textsBefore = sentTexts.length;
  clock = when;
  const check = (label, ok, proof = "") => checks.push({ label, ok: Boolean(ok), proof: String(proof) });
  try {
    await body(log, check, () => sentTexts.slice(textsBefore));
  } catch (err) {
    check("Scenario ran without errors", false, err.message);
  } finally {
    clock = null;
  }
  const passed = checks.length > 0 && checks.every((c) => c.ok);
  console.log(`[${passed ? "PASS" : "FAIL"}] ${title}`);
  checks.filter((c) => !c.ok).forEach((c) => console.log(`   x ${c.label}: ${c.proof}`));
  return { title, when: fmtClock(when, tz), log, checks, passed };
}

async function askTransfer(call, text) {
  let r = await call.say(text);
  if (r.action === "listen" && /text you/i.test(r.say)) r = await call.say("Yes");
  return r;
}

async function runScenarios(hours, tz) {
  const open = clockFor(hours, tz, true);
  const closed = clockFor(hours, tz, false);
  const slot = bookingSlot(hours, tz);
  const [car] = await q("SELECT make, model FROM merchandising_vehicles WHERE dealership_id = ? AND status = 'LIVE' ORDER BY id LIMIT 1", [DEALER_ID]);
  const carName = `${car.make} ${car.model}`;

  const live = await scenario("1. Live transfer", open, tz, async (log, check) => {
    const call = newCall("live", log);
    const g = await call.start();
    check("AI answers the call", g.action === "listen" && g.say, g.action);
    const v = await call.say(`Hi, do you have the ${carName}?`);
    check("Vehicle inquiry is answered", v.action === "listen" && v.say.includes(car.model), v.say);
    const t = await askTransfer(call, "Can I speak to a human on the team?");
    check("Webhook dials the transfer target", t.action === "dial" && t.dialed.includes(FAKE_STAFF), t.dialed.join(", ") || t.action);
    const row = await call.row();
    check("voice_calls shows the transfer", row.status === "transferred" && row.transferred_to === "senior_closer",
      `status=${row.status}, transferred_to=${row.transferred_to}`);
    const w = await call.whisper();
    check("Staff whisper is returned", w.say, w.say);
    const done = await call.dial("completed");
    const after = await call.row();
    check("Answered transfer ends the call", done.action === "hangup" && after.status === "completed", `status=${after.status}`);
    await call.end();
  });

  const afterHours = await scenario("3. After hours", closed, tz, async (log, check, texts) => {
    const call = newCall("afterhours", log);
    const g = await call.start();
    check("AI answers after hours", g.action === "listen" && g.say, g.action);
    const h = await call.say("What are your hours?");
    const next = realNextOpen({ timezone: tz, voice_hours_json: hours }, closed);
    check("Store hours and closed status are given", h.say.includes(describeHours(hours)) && /closed for today/i.test(h.say), h.say);
    const t = await call.say("Can I speak to a salesperson?");
    check("No transfer is dialed", t.action === "listen", t.action);
    const nextWhen = next.phrase.replace(/^first thing /, "");
    check("Caller hears the next opening time", /closed/i.test(t.say) && t.say.includes(nextWhen), t.say);
    const staff = texts().find((m) => m.to === FAKE_STAFF && /After-hours callback/.test(m.body));
    check("Callback request goes to the closer", staff && staff.body.includes(`Caller (${CALLER})`), staff?.body || "none");
    const row = await call.row();
    const mem = parseBookingMemory(row.booking_memory, row.from_number);
    check("Call is marked for after-hours follow-up", Number(row.missed) === 1 && mem.outcome === "after_hours_book",
      `missed=${row.missed}, outcome=${mem.outcome}`);
    await call.end();
  });

  const missed = await scenario("2. Missed transfer → SMS + the AI books", open, tz, async (log, check, texts) => {
    const call = newCall("missed", log);
    const smsCount = async () => Number((await q(
      `SELECT COUNT(*) AS n FROM conversation_messages m JOIN leads l ON l.id = m.lead_id
       WHERE l.dealership_id = ? AND l.customer_phone = ? AND m.channel = 'sms'`, [DEALER_ID, CALLER]))[0].n);
    const smsBefore = await smsCount();
    await call.start();
    const t = await askTransfer(call, "I'd like to talk to someone please.");
    check("Transfer is attempted", t.action === "dial" && t.dialed.includes(FAKE_STAFF), t.dialed.join(", ") || t.say);
    const r = await call.dial("no-answer");
    const buyerSms = texts().find((m) => m.to === CALLER);
    const staffSms = texts().find((m) => m.to === FAKE_STAFF && /Missed transfer callback/.test(m.body));
    check("Missed-call text goes to the caller", buyerSms, buyerSms?.body || "none");
    check("Callback text goes to the closer", staffSms, staffSms?.body || "none");
    check("AI comes back and offers a visit", r.action === "listen" && /nobody picked up/i.test(r.say) && /texted you/i.test(r.say), r.say);
    const s1 = await call.say(`Okay, ${slot.spoken} works for me.`);
    check("AI asks for the caller's name", /name/i.test(s1.say), s1.say);
    const s2 = await call.say("My name is Jordan Rivera");
    check("AI reads back the caller's number", /555-010-9901/.test(s2.say), s2.say);
    const s3 = await call.say("Yes, that's my number");
    check("Booking is confirmed", s3.action === "hangup" && /all set/i.test(s3.say), s3.say);
    const row = await call.row();
    const [appt] = await q("SELECT id, DATE_FORMAT(appointment_date, '%Y-%m-%d') AS d, appointment_time FROM appointments WHERE lead_id = ?", [row.lead_id]);
    check("Appointment row is saved", appt && appt.d === slot.date && appt.appointment_time === slot.time,
      appt ? `${appt.id} ${appt.d} ${appt.appointment_time}` : "none");
    const smsAfter = await smsCount();
    check("Missed-call text is saved in the Inbox", smsAfter === smsBefore + 1, `sms messages ${smsBefore} → ${smsAfter}`);
    await call.end();
  });

  const repeat = await scenario("4. Repeat caller after booking", open, tz, async (log, check) => {
    const [lead] = await q("SELECT id FROM leads WHERE dealership_id = ? AND customer_phone = ?", [DEALER_ID, CALLER]);
    const call = newCall("repeat", log);
    let g = await call.start();
    if (g.action === "dial") {
      check("Booked caller rings the closer first", g.dialed.includes(FAKE_STAFF), g.dialed.join(", "));
      g = await call.dial("no-answer");
    }
    check("AI answers the repeat call", g.action === "listen" && g.say, g.action);
    const row = await call.row();
    check("Same lead is reused", lead && row.lead_id === lead.id, `lead_id=${row.lead_id}`);
    const a = await call.say("Hi, I just booked. Is my appointment still on the calendar?");
    check("AI confirms the existing appointment", /confirmed/i.test(a.say) && a.say.includes(slot.time.split(" ")[0]), a.say);
    const b = await call.say("What is your address?");
    check("Follow-up question is answered", b.action === "listen" && /3330|Miami/i.test(b.say), b.say);
    check("Booked caller is not asked to book again", !/set up a visit/i.test(b.say) && b.say.includes(slot.time.split(" ")[0]), b.say);
    const [n] = await q("SELECT COUNT(*) AS n FROM appointments WHERE lead_id = ?", [row.lead_id]);
    check("No duplicate appointment is created", Number(n.n) === 1, `appointments=${n.n}`);
    await call.end();
  });

  return [live, missed, afterHours, repeat];
}

// ---------------------------------------------------------------- SQL proof
const proof = (title, sql, rows, ok, note = "") => ({ title, sql: sql.trim(), rows, passed: Boolean(ok), note });

function validIana(tz) {
  if (!tz || !/\//.test(tz) && tz !== "UTC") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function hoursProblem(raw) {
  if (raw == null || raw === "") return "";
  let obj = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return "invalid JSON"; }
  }
  if (!obj || typeof obj !== "object") return "invalid hours";
  const parsed = answerMode.parseVoiceHours(obj);
  for (const [i, key] of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].entries()) {
    if (obj[key] && !dayWindow(parsed, i)) return `bad ${key} hours`;
  }
  return [0, 1, 2, 3, 4, 5, 6].some((i) => dayWindow(parsed, i)) ? "" : "no open days";
}

async function sqlChecks() {
  const out = [];
  const [lead] = await q("SELECT id FROM leads WHERE dealership_id = ? AND customer_phone = ?", [DEALER_ID, CALLER]);
  const leadId = lead?.id || "";

  const apptSql = `SELECT a.id, a.lead_id, a.customer_name, a.vehicle, DATE_FORMAT(a.appointment_date, '%Y-%m-%d') AS appointment_date,
       a.appointment_time, a.status, a.notes, l.status AS lead_status, l.timeline
FROM appointments a JOIN leads l ON l.id = a.lead_id
WHERE l.dealership_id = '${DEALER_ID}' AND l.customer_phone = '${CALLER}'`;
  const appts = await q(apptSql);
  out.push(proof("Appointment saved in the appointments table", apptSql, appts,
    appts.length === 1 && appts[0].status === "SCHEDULED" && appts[0].lead_status === "APPOINTMENT"));

  const msgSql = `SELECT sender_type, channel, message
FROM conversation_messages
WHERE lead_id = '${leadId}' AND channel = 'voice'
ORDER BY created_at`;
  const msgs = await q(msgSql);
  const norm = (s) => String(s || "").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  const expected = [...spokenByCall.values()].flat();
  let cursor = 0;
  const missing = expected.filter((t) => {
    const at = msgs.findIndex((m, i) => i >= cursor && m.sender_type === t.sender && norm(m.message) === norm(t.text));
    if (at < 0) return true;
    cursor = at + 1;
    return false;
  });
  const count = (s) => msgs.filter((m) => m.sender_type === s).length;
  out.push(proof("Both sides of the call saved in conversation_messages (voice)", msgSql, msgs,
    count("CUSTOMER") > 0 && count("AI") > 0 && expected.length > 0 && !missing.length,
    `${count("CUSTOMER")} caller messages and ${count("AI")} AI messages. ${expected.length - missing.length}/${expected.length} spoken turns are saved in order.` +
      (missing.length ? ` Missing: ${missing.map((t) => `${t.sender}: ${t.text}`).join(" | ")}` : "")));

  const callSql = `SELECT id, status, transferred_to, missed, duration_seconds, booking_stage, summary
FROM voice_calls WHERE from_number = '${CALLER}' AND dealership_id = '${DEALER_ID}' ORDER BY started_at, created_at`;
  const calls = await q(callSql);
  const transcripts = new Map((await q("SELECT id, transcript FROM voice_calls WHERE lead_id = ?", [leadId])).map((r) => [r.id, norm(r.transcript)]));
  const ownSummary = (c) => {
    const turns = spokenByCall.get(c.id) || [];
    const first = turns.find((t) => t.sender === "CUSTOMER");
    const transcript = transcripts.get(c.id) || "";
    const foreign = [...spokenByCall].some(([id, other]) => id !== c.id &&
      other.some((t) => t.sender === "CUSTOMER" && t.text.length > 8 && transcript.includes(`CUSTOMER: ${norm(t.text)}`)));
    const ended = msgs.some((m) => m.message.startsWith("Voice call ended.") && m.message.endsWith(c.summary));
    return first && c.summary?.includes(first.text) && !foreign && ended &&
      turns.every((t) => transcript.includes(`${t.sender}: ${norm(t.text)}`));
  };
  out.push(proof("All 4 calls are closed with their own summary and transcript", callSql, calls,
    calls.length === 4 && calls.every((c) => c.status === "completed" && c.summary && ownSummary(c))));

  const portal = require("../src/services/dealershipPortalService");
  const list = await portal.listConversations(DEALER_ID, { search: "5550109901" });
  const thread = leadId ? await portal.getConversation(DEALER_ID, leadId) : null;
  const inboxRow = list.conversations.find((c) => (c.leadId || c.id) === leadId);
  const voiceMsgs = (thread?.messages || []).filter((m) => String(m.channel).toLowerCase() === "voice");
  const wantLabel = appts[0] ? `${appts[0].appointment_date} at ${appts[0].appointment_time}` : "";
  out.push(proof("Inbox API returns the caller, voice messages and appointment",
    "-- dealershipPortalService.listConversations / getConversation (the Inbox API)",
    [{ lead_id: leadId, listed: Boolean(inboxRow), voice_messages: voiceMsgs.length, appointment: thread?.appointmentTime || "" }],
    inboxRow && voiceMsgs.length > 0 && wantLabel && thread?.appointmentTime === wantLabel));

  const tzSql = `SELECT id, name, status, timezone, voice_hours_json
FROM dealerships
WHERE archived_at IS NULL AND status IN ('Live', 'Active', 'Demo')
ORDER BY id`;
  const dealers = await q(tzSql);
  const tzRows = dealers.map((d) => {
    const problem = hoursProblem(d.voice_hours_json);
    return {
      id: d.id, name: d.name, status: d.status, timezone: d.timezone,
      timezone_ok: validIana(d.timezone) ? "yes" : "NO",
      hours: problem || `${describeHours(answerMode.parseVoiceHours(d.voice_hours_json))}${d.voice_hours_json ? "" : " (default, none saved)"}`,
      ok: validIana(d.timezone) && !problem,
    };
  });
  const defaults = dealers.filter((d) => !d.voice_hours_json).map((d) => d.name);
  const { hours, timeZone } = await loadDealerHours(DEALER_ID);
  const [stored] = await q(
    "SELECT DATE_FORMAT(appointment_starts_at, '%Y-%m-%d %H:%i') AS utc FROM appointments WHERE lead_id = ?", [leadId]);
  const a = appts[0];
  const t = String(a?.appointment_time || "").match(/^(\d{1,2}):(\d{2}) (AM|PM)$/);
  let slotOk = false;
  let slotNote = "No appointment to check against the dealer's hours.";
  if (a && t && stored) {
    const [y, mo, d] = a.appointment_date.split("-").map(Number);
    const h = (Number(t[1]) % 12) + (t[3] === "PM" ? 12 : 0);
    const mi = Number(t[2]);
    const utc = zonedToUtc(timeZone, y, mo, d, h, mi).toISOString().slice(0, 16).replace("T", " ");
    const inHours = slotWithinDealerHours(hours, new Date(Date.UTC(y, mo - 1, d)).getUTCDay(), h, mi);
    slotOk = inHours && utc === stored.utc;
    slotNote = `The test appointment (${a.appointment_date} ${a.appointment_time} ${timeZone}) is ${inHours ? "inside" : "outside"} store hours; appointment_starts_at is ${stored.utc} UTC (expected ${utc} UTC).`;
  }
  out.push(proof("Valid time zones and hours", tzSql,
    tzRows.map(({ ok, ...r }) => r), tzRows.length > 0 && tzRows.every((r) => r.ok) && slotOk,
    `${slotNote}${defaults.length ? ` No hours are saved for ${defaults.join(", ")}, so the built-in default hours apply.` : ""}`));

  const magSql = `SELECT COUNT(*) AS rooftops,
       SUM(status = 'Inactive') AS inactive,
       SUM(COALESCE(sms_phone_number, '') <> '' OR COALESCE(phone, '') <> '' OR COALESCE(senior_closer_mobile, '') <> ''
           OR COALESCE(sms_manager_mobile, '') <> '' OR COALESCE(voice_test_transfer_phone, '') <> ''
           OR COALESCE(voice_staff_ring_phones, '') NOT IN ('', '[]') OR COALESCE(voice_bdc_phones, '') NOT IN ('', '[]')
           OR COALESCE(sales_alert_phones, '') NOT IN ('', '[]')) AS with_numbers,
       SUM(COALESCE(sms_provider, '') <> '' OR COALESCE(sms_auth_token, '') <> '' OR email_ai_enabled = 1) AS with_live_routing,
       (SELECT COUNT(*) FROM voice_calls v JOIN dealerships m ON m.id = v.dealership_id WHERE m.group_tag = 'Murgado') AS voice_calls,
       (SELECT COALESCE(SUM(b.amount_due), 0) FROM billing_invoices b JOIN dealerships m ON m.id = b.dealership_id WHERE m.group_tag = 'Murgado') AS invoices_usd,
       (SELECT COALESCE(SUM(g.fee_usd), 0) FROM model31_billing_ledger g JOIN dealerships m ON m.id = g.dealership_id WHERE m.group_tag = 'Murgado') AS ledger_usd,
       (SELECT COALESCE(SUM(c.amount), 0) FROM model31_charges c JOIN dealerships m ON m.id = c.dealership_id WHERE m.group_tag = 'Murgado') AS charges_usd,
       (SELECT COALESCE(SUM(s.fee_usd), 0) FROM sold_attribution_log s JOIN dealerships m ON m.id = s.dealership_id WHERE m.group_tag = 'Murgado') AS sold_fees_usd
FROM dealerships
WHERE group_tag = 'Murgado' AND archived_at IS NULL`;
  const mag = await q(magSql);
  const m = mag[0];
  const cost = Number(m.invoices_usd) + Number(m.ledger_usd) + Number(m.charges_usd) + Number(m.sold_fees_usd);
  out.push(proof("Murgado: 32 inactive rooftops, no numbers, $0", magSql, mag,
    Number(m.rooftops) === 32 && Number(m.inactive) === 32 && Number(m.with_numbers) === 0 &&
      Number(m.with_live_routing) === 0 && Number(m.voice_calls) === 0 && cost === 0));

  const goldenSql = `SELECT COUNT(*) AS golden_examples FROM golden_conversation_examples WHERE lead_id = '${leadId}'`;
  const golden = await q(goldenSql);
  out.push(proof("Test caller was not saved as a golden example", goldenSql, golden, Number(golden[0].golden_examples) === 0));
  return { out, leadId };
}

// ---------------------------------------------------------------- report
const cell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 260);
function table(rows) {
  if (!rows.length) return "_No rows._";
  const keys = Object.keys(rows[0]);
  return [`| ${keys.join(" | ")} |`, `|${keys.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${keys.map((k) => cell(r[k])).join(" | ")} |`)].join("\n");
}

function writeReport(scenarios, sql, leadId) {
  const all = [...scenarios, ...sql];
  const passed = all.filter((x) => x.passed).length;
  const lines = [
    `# Model 31 Routing and Database Test — ${passed}/${all.length} Passed`,
    "",
    `Generated: ${new Date().toISOString()}  `,
    `Dealer: \`${DEALER_ID}\` (local DB) · Test caller: \`${CALLER}\` · Lead: \`${leadId}\``,
    "",
    "Calls ran through the production Twilio webhook handlers with signed requests. Texts were captured instead of sent, and transfers dialed a fake staff number. The dealer's settings were restored after the run. The after-hours call ran before the booking call so one caller could cover all four scenarios.",
    "",
    "## Summary",
    "",
    "| Check | Result |",
    "|-------|--------|",
    ...all.map((x) => `| ${x.title} | ${x.passed ? "PASS" : "FAIL"} |`),
    "",
    "## Call scenarios",
    "",
  ];
  for (const s of scenarios) {
    lines.push(`### ${s.passed ? "PASS" : "FAIL"} — ${s.title}`, "", `Store clock: ${s.when}`, "",
      "| Assertion | Result | Proof |", "|-----------|--------|-------|",
      ...s.checks.map((c) => `| ${cell(c.label)} | ${c.ok ? "PASS" : "FAIL"} | ${cell(c.proof)} |`),
      "", ...s.log, "");
  }
  lines.push("## Database proof", "");
  for (const p of sql) {
    lines.push(`### ${p.passed ? "PASS" : "FAIL"} — ${p.title}`, "", "```sql", p.sql, "```", "", table(p.rows), "");
    if (p.note) lines.push(p.note, "");
  }
  lines.push("## Cleanup", "", "The test caller stays for the frontend Inbox check. Remove it afterwards with:", "",
    "```", "node scripts/testVoiceRouting.js --cleanup", "```", "");
  fs.writeFileSync(REPORT, lines.join("\n"), "utf8");
  return { passed, total: all.length };
}

async function main() {
  if (!["127.0.0.1", "localhost", "::1"].includes(String(process.env.DB_HOST || "127.0.0.1"))) {
    throw new Error("This test only runs against a local database.");
  }
  if (process.argv.includes("--cleanup")) {
    await restoreDealer();
    console.log(`Removed ${await cleanup()} test caller lead(s) and the routing test data.`);
    return;
  }
  if (!process.env.OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY in .env");
  const server = await startServer();
  const log = console.log;
  const error = console.error;
  let scenarios;
  let result;
  try {
    await cleanup();
    await prepareDealer();
    await seed();
    const { hours, timeZone } = await loadDealerHours(DEALER_ID);
    console.log = (...a) => (/^\[(VOICE|VOICE-JUDGE)\]/.test(String(a[0])) ? undefined : log(...a));
    console.error = (...a) => (/^\[INTEGRITY\]/.test(String(a[0])) ? undefined : error(...a));
    scenarios = await runScenarios(hours, timeZone);
  } finally {
    console.log = log;
    console.error = error;
    await restoreDealer();
    server.close();
  }
  result = await sqlChecks();
  result.out.forEach((p) => log(`[${p.passed ? "PASS" : "FAIL"}] ${p.title}`));
  const { passed, total } = writeReport(scenarios, result.out, result.leadId);
  log(`\nDone! ${passed}/${total} passed. Report saved to: ${REPORT}`);
  log(`Test caller ${CALLER} kept for the Inbox check (lead ${result.leadId}).`);
  if (passed !== total) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error("Routing test failed:", err);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}).finally(() => process.exit()));
