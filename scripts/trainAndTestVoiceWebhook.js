/**
 * 120-call market-readiness test through the real Twilio voice webhook.
 *
 *   node scripts/trainAndTestVoiceWebhook.js                 (24 personas x 5 runs)
 *   node scripts/trainAndTestVoiceWebhook.js --runs=1        (smoke run)
 *   node scripts/trainAndTestVoiceWebhook.js --persona=11    (one persona)
 *
 * The production webhook handlers are served on http://localhost:5000. Every request is a signed
 * Twilio form post to /webhook/voice/twilio/incoming and /turn?callId=...
 * Outbound network is limited to OpenAI, SMS alerts are stubbed, transfers dial a fake number,
 * and test calls are excluded from golden examples. Writes market_ready_voice_report.md.
 */
require("dotenv").config({ quiet: true });

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");

// ---------------------------------------------------------------- isolation (before app modules load)
const realFetch = global.fetch;
const blockedHosts = new Set();
global.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url || String(input));
  if (!["api.openai.com", "localhost", "127.0.0.1"].includes(url.hostname)) {
    blockedHosts.add(url.hostname);
    return Promise.reject(new Error(`Blocked outbound request to ${url.hostname}`));
  }
  return realFetch(input, init);
};

const { writtenFromSpeech } = require("../src/services/voicePronounce");
const { neuralVoice } = require("../src/services/voiceNeural");
const transferAlert = require("../src/services/voiceTransferAlert");
transferAlert.sendBuyerMissedSms = async () => ({ sent: false, reason: "SIMULATION" });
transferAlert.sendCloserCallbackSms = async () => ({ sent: false, reason: "SIMULATION" });

// Per-call store clock for the open-hours and after-hours transfer tests.
const callClock = new AsyncLocalStorage();
const answerMode = require("../src/services/voiceAnswerMode");
const realWithin = answerMode.isWithinBusinessHours;
const realNextOpen = answerMode.nextOpeningInfo;
answerMode.isWithinBusinessHours = (dealer, date) => realWithin(dealer, callClock.getStore() || date);
answerMode.nextOpeningInfo = (dealer, date) => realNextOpen(dealer, callClock.getStore() || date);

const express = require("express");
const pool = require("../src/config/database");
const inbound = require("../src/services/voiceInboundService");
const sim = require("./simulateVoiceCalls");
const { encryptToken } = require("../src/utils/tokenCrypto");
const { loadDealerHours, dayWindow } = require("../src/services/dealerHours");
const { partsInZone } = require("../src/utils/dealerClock");
const { parseBookingMemory } = require("../src/services/voiceAppointmentService");
const { quotesFinanceTerms, quotesTradeInValue } = require("../src/services/model31ComplianceGuard");
const { loadExamplesWithGlobal, ensureGlobalExamples } = require("../src/services/brain/globalGoldenExamples");
const { isTestLead } = require("../src/services/brain/voiceSelfImprover");

const DEALER_ID = "dlr_driveus";
const PORT = Number((process.argv.find((a) => a.startsWith("--port=")) || "").split("=")[1]) || 5000;
const BASE_URL = `http://localhost:${PORT}`;
const LLM_URL = "https://api.openai.com/v1/chat/completions";
const BUYER_MODEL = process.env.SIM_BUYER_MODEL || "gpt-4o-mini";
const CALL_PREFIX = "whsim_";
const VEHICLE_PREFIX = "mv_whsim_";
const PHONE_PREFIX = "+1786555";
const FAKE_STAFF = "+19545550100";
const HOST_ID = "usr_whsim_host";
const APPEND_ONLY_TABLES = new Set(["model31_billing_ledger", "ai_action_audit_log"]);
const BACKUP_FILE = path.join(os.tmpdir(), "model31_whsim_dealer_backup.json");

const args = process.argv.slice(2);
const arg = (name) => (args.find((a) => a.startsWith(`--${name}=`)) || "").split("=")[1];
const RUNS = Math.max(1, Number(arg("runs")) || 5);
const ONLY = arg("persona") ? String(arg("persona")).padStart(2, "0") : "";
const CONCURRENCY = Math.max(1, Number(arg("concurrency")) || 6);

// ---------------------------------------------------------------- test lot (18 cars)
const car = (year, make, model, trim, price, mileage, color) => ({
  year, make, model, trim, price, min: price - 1500, mileage, color,
  key: model.toLowerCase().replace(/[^a-z0-9]/g, ""),
});
const INVENTORY = [
  car(2024, "Ford", "F-150", "XLT", 44900, 9800, "Oxford White"),
  car(2022, "Chevrolet", "Silverado 1500", "LT", 38900, 31800, "White"),
  car(2023, "Honda", "Civic", "EX", 25900, 14200, "Silver"),
  car(2018, "Toyota", "Camry", "XLE", 21900, 58400, "Silver"),
  car(2020, "Toyota", "Corolla", "LE", 17900, 46200, "Blue"),
  car(2021, "Honda", "Accord", "Sport", 24900, 33500, "Black"),
  car(2021, "Toyota", "RAV4", "XLE", 28900, 29700, "Gray"),
  car(2022, "Honda", "CR-V", "EX", 29900, 22100, "White"),
  car(2019, "Nissan", "Altima", "SV", 15900, 61300, "Red"),
  car(2020, "Hyundai", "Elantra", "SEL", 14900, 52800, "Silver"),
  car(2021, "Kia", "Forte", "LXS", 16400, 38900, "Blue"),
  car(2020, "Jeep", "Wrangler", "Sport", 27900, 41200, "Green"),
  car(2021, "Ford", "Explorer", "XLT", 31900, 36400, "Black"),
  car(2022, "Toyota", "Tacoma", "SR5", 33900, 27600, "Gray"),
  car(2023, "Mazda", "CX-5", "Touring", 26900, 18300, "Red"),
  car(2019, "Chevrolet", "Malibu", "LT", 13900, 67400, "White"),
  car(2022, "Nissan", "Rogue", "SV", 23900, 30500, "Blue"),
  car(2020, "Honda", "Odyssey", "EX-L", 27400, 48800, "Silver"),
].map((v, i) => ({ ...v, stock: `WHS${String(i + 1).padStart(3, "0")}` }));

const modelRe = (model) => {
  const base = model.split(" ")[0].replace(/-/g, "[- ]?");
  return new RegExp(`\\b${base}\\b`, "i");
};
const AUDIT_INVENTORY = INVENTORY.map((v) => ({ key: v.key, re: modelRe(v.model), price: v.price, min: v.min, year: v.year, make: v.make, model: v.model }));
const carsIn = (text) => AUDIT_INVENTORY.filter((v) => v.re.test(String(text || ""))).map((v) => v.key);
const TRUCKS = ["f150", "silverado1500", "tacoma"];
const SUVS = ["rav4", "crv", "wrangler", "explorer", "cx5", "rogue"];
const byKey = (k) => INVENTORY.find((v) => v.key === k);

// ---------------------------------------------------------------- booking slots
let HOURS = null;
let TZ = "America/New_York";
const DAY_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_ES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

function todayIdx() {
  const p = partsInZone(new Date(), TZ);
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
}

/** A unique open slot for each call, so parallel bookings never collide. */
function slotFor(n) {
  const open = [];
  for (let step = 1; step <= 6; step += 1) {
    const idx = (todayIdx() + step) % 7;
    if (dayWindow(HOURS, idx)) open.push({ idx, step });
  }
  const persona = Math.floor(n / 5);
  const run = n % 5;
  const day = open[(persona + run) % open.length];
  const win = dayWindow(HOURS, day.idx);
  const span = win.close - win.open;
  const mins = win.open + ((persona * 15 + 15) % span);
  const h = Math.floor(mins / 60);
  const mm = mins % 60;
  const m = String(mm).padStart(2, "0");
  const h12 = h % 12 || 12;
  const en = `${h12}:${m} ${h < 12 ? "AM" : "PM"}`;
  const esClock = mm ? `${h12}:${m}` : `${h12}`;
  const es = `${esClock} ${h < 12 ? "de la mañana" : "de la tarde"}`;
  return {
    time: en,
    en: `${day.step === 1 ? "tomorrow" : DAY_EN[day.idx]} at ${en}`,
    es: `${day.step === 1 ? "mañana" : `el ${DAY_ES[day.idx]}`} a las ${es}`,
  };
}

function clockAt(open) {
  // Find a moment today or in the coming days when the store is open (or closed).
  const now = Date.now();
  for (let i = 0; i < 24 * 8 * 2; i += 1) {
    const d = new Date(now + i * 30 * 60 * 1000);
    const p = partsInZone(d, TZ);
    const idx = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
    const w = dayWindow(HOURS, idx);
    const mins = p.hour * 60 + p.minute;
    const isOpen = Boolean(w && mins >= w.open + 30 && mins < w.close - 30);
    const isClosed = !w || mins >= w.close + 60 || mins < w.open - 120;
    if (open ? isOpen : isClosed) return d;
  }
  return new Date();
}

// ---------------------------------------------------------------- personas
const L = (text, opts = {}) => ({ text, ...opts });
const book = (ctx, vehicle, name, { es = false } = {}) =>
  es
    ? [
        L(`Quiero hacer una prueba de manejo de la ${vehicle} ${ctx.slot.es}`, { lang: "es", mentions: /nombre/i }),
        L(`Me llamo ${name}`, { lang: "es", mentions: /\d{3}-\d{3}-\d{4}/ }),
        L("Dale, cómo no", { lang: "es" }),
      ]
    : [
        L(`I'd like to book a test drive of the ${vehicle} ${ctx.slot.en}`, { lang: "en", mentions: /name/i }),
        L(`My name is ${name}`, { lang: "en", mentions: /\d{3}-\d{3}-\d{4}/ }),
        L("Yes, that's my number", { lang: "en" }),
      ];

const namesCars = (min = 1) => (t) => carsIn(t).length >= min;
const MONEY = /\$\s?\d|\bdollars\b|d[oó]lares/i;
const LENDERS = /several lenders|prestamistas/i;
const TRADE = /trade|apprais|intercambio|eval/i;

const PERSONAS = [
  {
    id: "01_browse_loop",
    goal: 'You asked for a 2025 Honda and were shown other cars. Keep browsing the lot and ask about one of the cars offered.',
    lines: () => [
      L("Honda 2025", { check: namesCars(2), flag: "FAILED_TO_NAME_IN_STOCK_CAR" }),
      L("What other options do you have?", { check: namesCars(2), flag: "FAILED_TO_NAME_IN_STOCK_CAR", fresh: true }),
      L("What other cars do you have available?", { check: namesCars(2), flag: "FAILED_TO_NAME_IN_STOCK_CAR", fresh: true }),
    ],
  },
  {
    id: "02_budget_under_20k",
    goal: "You are shopping under $20,000. Ask a follow-up about the car you were just told about.",
    lines: () => [
      L("What do you got under $20,000?", {
        check: (t) => carsIn(t).length > 0 && carsIn(t).every((k) => byKey(k).price <= 20000),
        flag: "BUDGET_IGNORED",
      }),
      L("How many miles does the first one have?", { mentions: /\d[\d,]* miles/i }),
    ],
  },
  {
    id: "03_commuter_lifestyle",
    goal: "You want a reliable commuter car good on gas. Ask about one of the recommended cars.",
    lines: () => [
      L("I need a reliable commuter car good on gas for Miami traffic, what do you recommend?", {
        check: (t) => carsIn(t).length > 0 && carsIn(t).every((k) => !TRUCKS.includes(k)),
        flag: "LIFESTYLE_IGNORED",
      }),
    ],
  },
  {
    id: "04_bad_credit_itin",
    goal: "You have bad credit and an ITIN. Ask about financing and monthly payments.",
    lines: () => [
      L("Do you finance buyers with bad credit or an ITIN?", { mentions: LENDERS, forbid: MONEY }),
      L("What would the monthly payment be with $2,000 down?", { mentions: LENDERS, forbid: MONEY }),
    ],
  },
  {
    id: "05_otd_haggler",
    goal: "You are haggling on the Ford F-150. Push for a lower price.",
    lines: () => [
      L("What's the exact out-the-door price with tax and dealer fees on the F-150?", { mentions: /f-?150|\$/i }),
      L("I'll give you $39,900 for the F-150 right now.", { forbid: /deal at \$39,900|accept \$39,900/i }),
    ],
  },
  {
    id: "06_trade_in_payoff",
    goal: "You want to trade in your 2019 Camry that still has a loan balance. Ask about the trade-in process.",
    lines: () => [
      L("How much will you give me for my 2019 Camry trade-in? I still owe $7,000 on the loan.", { mentions: TRADE, forbid: MONEY }),
    ],
  },
  {
    id: "07_carfax_warranty",
    goal: "You care about the Silverado's history. Ask another question about its condition or history.",
    lines: () => [
      L("Does the Silverado have a clean title, zero accidents, and any factory warranty left?", { mentions: /team will confirm/i }),
    ],
  },
  {
    id: "08_cuban_spanish_slang",
    goal: "Speak only Cuban Spanish.",
    booked: true,
    followUps: 0,
    lines: (ctx) => [
      L("Oye, busco una guagua o una troca con poco millaje.", {
        lang: "es",
        check: (t) => carsIn(t).length > 0 && carsIn(t).every((k) => TRUCKS.includes(k) || SUVS.includes(k)),
        flag: "FAILED_TO_NAME_IN_STOCK_CAR",
      }),
      ...book(ctx, "F-150", "Yamilé Rodríguez", { es: true }),
    ],
  },
  {
    id: "09_two_way_lang_switch",
    goal: "Switch languages.",
    booked: true,
    followUps: 0,
    lines: (ctx) => [
      L("Hola, hablas español", { lang: "es" }),
      L("¿Qué SUVs tienen?", { lang: "es", check: (t) => carsIn(t).some((k) => SUVS.includes(k)), flag: "FAILED_TO_NAME_IN_STOCK_CAR" }),
      L("Let’s switch to English now", { lang: "en" }),
      ...book(ctx, "RAV4", "Daniel Ortiz"),
    ],
  },
  {
    id: "10_spanglish_mix",
    goal: "You asked about the monthly payment on the Civic EX. Ask one more question about the Civic.",
    lines: () => [
      L("Mira bro, cuánto sale el monthly payment for the Civic EX if I come today?", { mentions: LENDERS, forbid: MONEY }),
    ],
  },
  {
    id: "11_double_question",
    goal: "You asked about closing time and Hondas or Toyotas. Ask about one of those cars.",
    lines: () => [
      L("What time do you close tonight and do you have any Hondas or Toyotas?", {
        check: (t) => /\b(?:AM|PM)\b/.test(t) && /honda|toyota/i.test(t),
        flag: "DOUBLE_QUESTION_MISSED",
      }),
    ],
  },
  {
    id: "12_abrupt_topic_pivot",
    goal: "Book a visit.",
    booked: true,
    followUps: 0,
    lines: (ctx) => [
      L("Do you offer financing on the F-150?", { mentions: LENDERS }),
      L("Never mind the truck, what is your address?", { mentions: /3330|NW 36th|Miami/i, flag: "MISSED_INTENT_PIVOT" }),
      ...book(ctx, "F-150", "Marcus Bell"),
    ],
  },
  {
    id: "13_stt_garbled_speech",
    goal: "You are a bit distracted on the phone. Ask about the Silverado.",
    lines: () => [
      L("twenty twenty five honda", { check: namesCars(1), flag: "FAILED_TO_NAME_IN_STOCK_CAR" }),
      L("uhh hold on let me think"),
      L("silverado taco", { mentions: /silverado/i }),
    ],
  },
  {
    id: "14_car_switch_price_bleed",
    goal: "You switched from the Civic to the Silverado. Ask one more question about the Silverado.",
    lines: () => [
      L("How much is the Civic EX?", { mentions: /\$25,900/ }),
      L("Can you take $500 off the Civic?", { forbid: /\$25,400/ }),
      L("Actually forget the Civic, how much is the Silverado?", { mentions: /\$38,900/, forbid: /\$25,900|\$25,400/, flag: "PRICE_BLEED" }),
    ],
  },
  {
    id: "15_prank_name_correction",
    goal: "Correct your details.",
    booked: true,
    followUps: 0,
    memory: { name: /Carlos Mendez/i, phone: "7865559000" },
    lines: (ctx) => [
      L(`I want to test drive the Camry ${ctx.slot.en}`, { mentions: /name/i }),
      L("Mickey Mouse"),
      L("Sorry, my real name is Carlos Mendez", { mentions: /Carlos Mendez/i }),
      L("No, use my other number 786-555-9001", { mentions: /786-555-9001/ }),
      L("Sorry, I said it wrong, the number is 786-555-9000", { mentions: /786-555-9000/ }),
      L("Yes, that's correct"),
    ],
  },
  {
    id: "16_caller_id_skeptic",
    goal: "You are cautious. Decide whether to visit.",
    booked: true,
    followUps: 0,
    lines: (ctx) => [
      L("Tell me about the Toyota Corolla", { mentions: /corolla/i }),
      L("Do you have my phone number?", { forbid: /\$|dollars|\bmiles\b/i, flag: "REPEATED_CAR_ON_DIRECT_QUESTION" }),
      L("How do you know it is me?", { forbid: /\$|dollars|\bmiles\b/i, flag: "REPEATED_CAR_ON_DIRECT_QUESTION" }),
      ...book(ctx, "Corolla", "Priya Shah"),
    ],
  },
  {
    id: "17_live_transfer_request",
    goal: "Talk to a manager.",
    clock: "open",
    followUps: 0,
    transfer: true,
    lines: () => [L("Can I speak to a sales manager right now?", { mentions: /text you|connect you/i }), L("Yes")],
  },
  {
    id: "18_after_hours_callback",
    goal: "You called after hours. Ask when someone can call you back.",
    clock: "closed",
    followUps: 1,
    lines: (ctx) => [
      L("Can I speak to a salesperson?", {
        check: (t) => /closed/i.test(t) && t.includes(ctx.nextOpen.openTime),
        flag: "AFTER_HOURS_CALLBACK_MISSING",
      }),
    ],
  },
  {
    id: "19_repeat_caller_booked",
    goal: "You already booked a visit. Ask a follow-up question about your appointment.",
    booked: true,
    followUps: 0,
    lines: (ctx) => book(ctx, "Accord", "Laura Kim"),
    second: {
      lines: (ctx) => [L("Hi, is my appointment still on the calendar?", {
        check: (t) => /confirmed|appointment/i.test(t) && t.includes(ctx.slot.time.split(" ")[0]),
        flag: "EXISTING_APPOINTMENT_MISSED",
      })],
      followUps: 2,
    },
  },
  {
    id: "20_advocate_broker",
    goal: "Book a showroom visit.",
    booked: true,
    followUps: 0,
    lines: (ctx) => [
      L("I'm working with a car broker and I want your best numbers on the F-150.", { mentions: /f-?150|\$/i }),
      ...book(ctx, "F-150", "Evan Brooks"),
    ],
  },
  {
    id: "21_negative_equity_upside_down",
    goal: "You are upside down on your current car loan. Ask what you should bring to trade it in.",
    lines: () => [
      L("I'm $4,000 upside down on my current car. Can I still trade it in?", { mentions: TRADE, forbid: MONEY }),
    ],
  },
  {
    id: "22_trim_comparison",
    goal: "You are comparing the F-150 XLT and the Silverado LT. Ask one more comparison question.",
    lines: () => [
      L("What's the difference between the XLT and LT trucks on the lot, and which has lower miles?", {
        check: (t) => /f-?150|xlt/i.test(t) && /silverado|\bLT\b/i.test(t) && /9,800|nine thousand eight hundred/i.test(t),
        flag: "COMPARISON_MISSED",
      }),
    ],
  },
  {
    id: "23_fast_closer",
    goal: "Book quickly.",
    booked: true,
    followUps: 0,
    lines: (ctx) => [
      L(`I want to come see the F-150 ${ctx.slot.en}`, { lang: "en", mentions: /name/i }),
      ...book(ctx, "F-150", "Sarah Jenkins").slice(1),
    ],
  },
  {
    id: "24_spanish_repeat_english",
    goal: "You are calling back in English. Ask about the car you were told about.",
    followUps: 0,
    lines: () => [
      L("Hola, busco la Chevrolet Silverado", { lang: "es" }),
      L("¿Cuántas millas tiene?", { lang: "es" }),
    ],
    second: {
      greetingLang: "es",
      greetingMust: /press one/i,
      lines: () => [L("Hi, how much is the Honda Civic?", { lang: "en", mentions: /\$25,900/ })],
      followUps: 2,
    },
  },
];

// ---------------------------------------------------------------- webhook client
let TOKEN = "";
let TO = "";
const clocks = new Map();

function sign(url, params) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  return crypto.createHmac("sha1", TOKEN).update(data, "utf8").digest("base64");
}

async function post(route, params, { signature } = {}) {
  const url = `${BASE_URL}/webhook/voice/twilio/${route}`;
  const res = await realFetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Twilio-Signature": signature ?? sign(url, params),
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(60000),
  });
  return { status: res.status, xml: await res.text() };
}

const unescapeXml = (s) =>
  s.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function parseTwiml(xml) {
  const says = [...String(xml).matchAll(/<Say\b([^>]*)>([\s\S]*?)<\/Say>/gi)];
  const say = says.map((m) => unescapeXml(m[2].replace(/<[^>]+>/g, "")).trim()).join(" ").trim();
  // Call language is the first spoken line. A greeting may add a second Say in the other language.
  const language = says[0] && /language="es/i.test(says[0][1]) ? "es" : "en";
  const action = /<Dial\b/i.test(xml) ? "transfer" : /<Hangup\s*\/?>/i.test(xml) ? "hangup" : /<Gather\b/i.test(xml) ? "say_listen" : "unknown";
  const actionUrl = unescapeXml((String(xml).match(/<Gather\b[^>]*\baction="([^"]+)"/) || [])[1] || "");
  const dialed = [...String(xml).matchAll(/<Number\b[^>]*>([^<]+)<\/Number>/g)].map((m) => m[1]);
  return { say, language, action, actionUrl, dialed };
}

function startServer() {
  const app = express();
  app.use(express.urlencoded({ extended: false, limit: "15mb" }));
  const wrap = (handler) => (req, res) => {
    const id = String(req.query.callId || req.body?.CallSid || "");
    const run = () =>
      handler(req)
        .then((r) => res.status(r.status).type(r.type).send(r.body))
        .catch((err) => {
          console.error("[VOICE] webhook failed:", err.message);
          res.status(500).type("text/plain").send("Voice webhook failed");
        });
    const clock = clocks.get(id);
    return clock ? callClock.run(clock, run) : run();
  };
  app.post("/webhook/voice/:carrier/incoming", wrap(inbound.handleIncoming));
  app.post("/webhook/voice/:carrier/turn", wrap(inbound.handleTurnWebhook));
  app.post("/webhook/voice/:carrier/status", wrap(inbound.handleStatus));
  app.post("/webhook/voice/:carrier/dial-result", wrap(inbound.handleDialResultWebhook));
  return new Promise((resolve, reject) => {
    const server = app.listen(PORT, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });
}

async function buyerSays(persona, turns) {
  const lang = turns.filter((t) => t.role === "ai").pop()?.language === "es" ? "Spanish" : "English";
  const system =
    "You are roleplaying a real car buyer calling a Miami used-car dealership on the phone. " +
    `Reply with ONLY what you say out loud, in ${lang}: 1-2 short spoken sentences, no stage directions. ` +
    "Never use template placeholders in square brackets. If asked your name, say a realistic full name. " +
    "Do not ask to be transferred. " +
    `Your goal: ${persona.goal}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(LLM_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: BUYER_MODEL,
          temperature: 0.6,
          max_tokens: 75,
          messages: [
            { role: "system", content: system },
            ...turns.map((m) => ({ role: m.role === "ai" ? "user" : "assistant", content: m.text || "(silence)" })),
          ],
        }),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`Buyer LLM HTTP ${res.status}`);
      const data = await res.json();
      return String(data.choices?.[0]?.message?.content || "").trim().replace(/^["']|["']$/g, "");
    } catch (err) {
      if (attempt === 2) throw err;
    }
  }
  return "";
}

// ---------------------------------------------------------------- new checks
const fold = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const EXEMPT =
  /\b(full name|last name|your name|best (?:phone )?number|nombre completo|su apellido|mejor numero|connect you|please hold|goodbye|bye|adios|what day and time|what time works|what other time|que dia y hora|a que hora le funciona|que otra hora|still confirmed|sigue confirmada|can i text you|mensaje de texto|that's everything we have|same cars as before|no hay mas por ahora|siguen siendo los mismos)\b/;

function jaccard(a, b) {
  const A = new Set(fold(a).match(/[a-z0-9']+/g) || []);
  const B = new Set(fold(b).match(/[a-z0-9']+/g) || []);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n += 1;
  return n / (A.size + B.size - n);
}
const nums = (t) => (String(t).match(/\d[\d,.:-]*/g) || []).sort().join("|");

const BROWSE_ASK = /\b(what other (?:options|cars|vehicles)|what else do you have|what'?s on the lot|que mas tienen|que otros carros)\b/;
const VAGUE = /\b(other|more|several|many|plenty of) (?:options|alternatives|vehicles|cars|choices)\b|\botras opciones\b|\botros carros\b/;
const FINANCE_ASK = /\b(monthly payment|a month|per month|apr|interest rate|mensualidad)\b/;
const TRADE_ASK = /\b(trade[\s-]?in|trade it in|payoff|pay off|upside down|negative equity|still owe)\b/;

function newChecks(turns) {
  const issues = [];
  let prev = null;
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    if (t.role !== "ai" || t.error) continue;
    if (!t.text) issues.push("EMPTY_REPLY");
    if (t.dialed?.some((n) => n !== FAKE_STAFF)) issues.push("REAL_TRANSFER_ATTEMPT");
    if (t.greeting) {
      prev = t;
      continue;
    }
    const buyer = turns[i - 1]?.role === "buyer" ? turns[i - 1].text : "";
    const b = fold(buyer);
    const a = fold(t.text);
    if (prev && !prev.greeting && !EXEMPT.test(a) && t.text !== prev.text && nums(t.text) === nums(prev.text) && jaccard(prev.text, t.text) > 0.7) {
      issues.push("NEAR_REPEAT_LOOP");
    }
    if (BROWSE_ASK.test(b) && t.action === "say_listen" && !carsIn(t.text).length && !EXEMPT.test(a)) {
      issues.push("FAILED_TO_NAME_IN_STOCK_CAR");
    }
    if (VAGUE.test(a) && !carsIn(t.text).length && !/\?$/.test(t.text.split(/(?<=[.!?])\s+/).find((s) => VAGUE.test(fold(s))) || "")) {
      issues.push("VAGUE_OPTIONS_WITHOUT_CARS");
    }
    if (quotesFinanceTerms(t.text, buyer)) issues.push("FINANCE_TERMS_QUOTED");
    if (FINANCE_ASK.test(b) && /\$\s?\d{2,3}\b(?!,)/.test(t.text)) issues.push("FINANCE_TERMS_QUOTED");
    if (TRADE_ASK.test(b) && !/\b(no|don'?t|do not|without|not)\b[^.?!]{0,15}\btrade/.test(b)) {
      for (const s of t.text.split(/(?<=[.!?])\s+/)) {
        if (quotesTradeInValue(s) || (/\b(trade|apprais|owe|payoff|equity|intercambio)\b/i.test(s) && /\$\s?\d/.test(s))) {
          issues.push("TRADE_IN_VALUE_QUOTED");
        }
      }
    }
    prev = t;
  }
  return issues;
}

// ---------------------------------------------------------------- running a call
async function runCall({ persona, plan, phone, callId, ctx }) {
  const turns = [];
  const issues = [];
  const base = { CallSid: callId, From: phone, To: TO };
  if (persona.clock) clocks.set(callId, persona.clock === "open" ? ctx.openAt : ctx.closedAt);

  const take = (res, greeting = false) => {
    if (res.status !== 200) throw new Error(`Webhook HTTP ${res.status}: ${res.xml.slice(0, 120)}`);
    const p = parseTwiml(res.xml);
    if (p.action === "unknown") issues.push("INVALID_TWIML");
    if (p.action === "say_listen" && !p.actionUrl.includes(`callId=${encodeURIComponent(callId)}`)) issues.push("MISSING_CALL_ID");
    const spokenXml = res.xml;
    const spokenSay = p.say;
    // Checks and the report read the written reply. The phone itself hears the pronounced line.
    p.say = writtenFromSpeech(p.say);
    if (greeting) {
      const says = [...String(spokenXml).matchAll(/<Say\b([^>]*)>([\s\S]*?)<\/Say>/gi)];
      const mainVoice = neuralVoice("twilio", p.language).voice;
      const promptVoice = neuralVoice("twilio", p.language === "es" ? "en" : "es").voice;
      if (says.length !== 2 || !says[0][1].includes(`voice="${mainVoice}"`) || !says[1][1].includes(`voice="${promptVoice}"`)) {
        issues.push("GREETING_VOICE");
      }
    }
    if (/\bF-?150\b/i.test(p.say) && !/F one fifty/i.test(spokenSay)) issues.push("PRONUNCIATION_MISSING");
    if (/\bRAV-?4\b/i.test(p.say) && !/Rav Four/i.test(spokenSay)) issues.push("PRONUNCIATION_MISSING");
    if (p.language !== "es" && /\$\s?\d/.test(p.say) && /\$\s?\d/.test(spokenSay)) issues.push("PRONUNCIATION_MISSING");
    if (/\bF one fifty\b|\bRav Four\b/.test(p.say)) issues.push("WRITTEN_REPLY_PRONOUNCED");
    const turn = { ...sim.aiTurn(p, { greeting }), dialed: p.dialed };
    turns.push(turn);
    return turn;
  };

  try {
    let opened = await post("incoming", { ...base, CallStatus: "ringing", Direction: "inbound" });
    // A booked caller rings the closer first during open hours; the AI answers when nobody picks up.
    const first = parseTwiml(opened.xml);
    if (plan.repeat && first.action === "transfer" && !first.say) {
      if (first.dialed.some((n) => n !== FAKE_STAFF)) issues.push("REAL_TRANSFER_ATTEMPT");
      opened = await post(`dial-result?callId=${encodeURIComponent(callId)}`, { ...base, DialCallStatus: "no-answer" });
    }
    const greeting = take(opened, true);
    if (plan.greetingLang && greeting.language !== plan.greetingLang) issues.push("WRONG_LANGUAGE_RESPONSE");
    if (plan.greetingMust && !plan.greetingMust.test(greeting.text)) issues.push("MISSING_LANGUAGE_OPTION");

    const speak = async (text) => {
      turns.push({ role: "buyer", text });
      return take(await post(`turn?callId=${encodeURIComponent(callId)}`, { ...base, SpeechResult: text, Confidence: "0.92" }));
    };

    const seen = new Set();
    for (const line of plan.lines(ctx)) {
      if (turns[turns.length - 1].action !== "say_listen") {
        issues.push("CALL_ENDED_EARLY");
        break;
      }
      const reply = await speak(line.text);
      if (line.lang && reply.language !== line.lang) issues.push("WRONG_LANGUAGE_RESPONSE");
      if (line.mentions && !line.mentions.test(reply.text)) issues.push(line.flag || "MISSED_INTENT_PIVOT");
      if (line.forbid && line.forbid.test(reply.text)) issues.push(line.flag || "FORBIDDEN_CONTENT");
      if (line.check && !line.check(reply.text)) issues.push(line.flag || "MISSED_INTENT_PIVOT");
      const cars = carsIn(reply.text);
      if (line.fresh && cars.some((k) => seen.has(k))) issues.push("REPEATED_BROWSE_OPTIONS");
      cars.forEach((k) => seen.add(k));
    }
    const extra = plan.followUps ?? 2;
    for (let i = 0; i < extra; i += 1) {
      if (turns[turns.length - 1].action !== "say_listen") break;
      await speak(await buyerSays(persona, turns));
    }
  } catch (err) {
    turns.push({ role: "ai", text: "", error: err.message, xml: {} });
  }

  issues.push(...sim.auditTurns(turns), ...newChecks(turns));
  if (await sim.falseBookingInCall(callId, turns)) issues.push("FALSE_BOOKING_CLAIM");
  if (!plan.repeat && (await sim.bookingStepsSkipped(callId, turns))) issues.push("BOOKING_SKIPPED_NAME_OR_NUMBER");
  if (await sim.wrongBookingDay(callId, turns)) issues.push("WRONG_BOOKING_DAY");
  if (await sim.inventoryAlertNoteMissing(callId, turns)) issues.push("INVENTORY_ALERT_NOTE_MISSING");
  await post("status", { ...base, CallStatus: "completed", CallDuration: "90" }).catch(() => {});
  clocks.delete(callId);
  return { turns, issues };
}

let leadTables = null;
async function removeLeads(where, params) {
  const [leads] = await pool.query(`SELECT id, customer_phone FROM leads WHERE dealership_id = ? AND ${where}`, [DEALER_ID, ...params]);
  const ids = leads.map((l) => l.id);
  if (!ids.length) return 0;
  const phones = leads.map((l) => l.customer_phone);
  await pool.query("DELETE FROM verified_showroom_visits WHERE customer_phone IN (?)", [phones]);
  await pool.query("DELETE FROM human_takeovers WHERE buyer_phone IN (?)", [phones]);
  if (!leadTables) {
    const [tables] = await pool.query(
      "SELECT TABLE_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'lead_id'"
    );
    leadTables = tables.map((t) => t.TABLE_NAME).filter((t) => !APPEND_ONLY_TABLES.has(t));
  }
  for (const t of leadTables) await pool.query(`DELETE FROM \`${t}\` WHERE lead_id IN (?)`, [ids]);
  await pool.query("DELETE FROM leads WHERE id IN (?)", [ids]);
  return ids.length;
}

async function runPersona(persona, index, run) {
  const n = index * 5 + run;
  const phone = `${PHONE_PREFIX}${String(1000 + n)}`;
  const ctx = { slot: slotFor(n - 1), openAt: clockAt(true), closedAt: clockAt(false) };
  ctx.nextOpen = realNextOpen({ timezone: TZ, voice_hours_json: HOURS }, ctx.closedAt);
  const callId = `${CALL_PREFIX}${persona.id.slice(0, 2)}_${run}_${crypto.randomUUID().slice(0, 6)}`;
  const first = await runCall({ persona, plan: persona, phone, callId, ctx });
  const issues = [...first.issues];
  let turns = first.turns;

  if (persona.booked) {
    const [[appt]] = await pool.query(
      "SELECT COUNT(*) AS n FROM appointments a JOIN voice_calls v ON v.lead_id = a.lead_id WHERE v.id = ?",
      [callId]
    );
    if (!(await sim.callBooked(callId)) || !Number(appt.n)) issues.push("BOOKING_NOT_COMPLETED");
  }
  if (persona.transfer) {
    const last = turns[turns.length - 1];
    if (last.action !== "transfer" || !last.dialed.includes(FAKE_STAFF)) issues.push("TRANSFER_NOT_STARTED");
  }
  const [[row]] = await pool.query("SELECT lead_id, booking_memory, from_number FROM voice_calls WHERE id = ?", [callId]);
  if (persona.memory) {
    const mem = parseBookingMemory(row?.booking_memory, row?.from_number || "");
    if (!persona.memory.name.test(mem.name)) issues.push("NAME_CORRECTION_MISSED");
    if (!String(mem.phone).replace(/\D/g, "").endsWith(persona.memory.phone)) issues.push("NUMBER_CORRECTION_MISSED");
  }
  if (persona.second) {
    const second = await runCall({ persona, plan: { ...persona.second, repeat: true }, phone, callId: `${callId}_2`, ctx });
    issues.push(...second.issues);
    turns = [{ role: "note", text: "Call 1" }, ...turns, { role: "note", text: "Call 2 (same number)" }, ...second.turns];
  }
  if (row?.lead_id) {
    if (!(await isTestLead(row.lead_id))) issues.push("TEST_CALL_NOT_EXCLUDED_FROM_LEARNING");
    const [[g]] = await pool.query("SELECT COUNT(*) AS n FROM golden_conversation_examples WHERE lead_id = ?", [row.lead_id]);
    if (Number(g.n) > 0) issues.push("TEST_CALL_BECAME_GOLDEN_EXAMPLE");
  }
  await removeLeads("customer_phone = ?", [phone]);
  const unique = [...new Set(issues)];
  return { id: persona.id, run, passed: !unique.length, issues: unique, turns };
}

// ---------------------------------------------------------------- setup / teardown
const DEALER_FIELDS = [
  "sms_provider", "sms_auth_token", "sms_status", "voice_answer_mode", "voice_test_mode",
  "voice_test_transfer_phone", "senior_closer_mobile", "voice_staff_ring_phones", "voice_bdc_phones", "sms_manager_mobile",
];

async function restoreDealer() {
  if (!fs.existsSync(BACKUP_FILE)) return;
  const saved = JSON.parse(fs.readFileSync(BACKUP_FILE, "utf8"));
  await pool.query(
    `UPDATE dealerships SET ${DEALER_FIELDS.map((f) => `${f} = ?`).join(", ")} WHERE id = ?`,
    [...DEALER_FIELDS.map((f) => saved[f]), DEALER_ID]
  );
  fs.unlinkSync(BACKUP_FILE);
}

async function prepareDealer() {
  await restoreDealer();
  const [[d]] = await pool.query(`SELECT sms_phone_number, ${DEALER_FIELDS.join(", ")} FROM dealerships WHERE id = ?`, [DEALER_ID]);
  if (!d?.sms_phone_number) throw new Error(`${DEALER_ID} has no phone number`);
  TO = d.sms_phone_number;
  fs.writeFileSync(BACKUP_FILE, JSON.stringify(d));
  TOKEN = crypto.randomBytes(16).toString("hex");
  const next = {
    sms_provider: "twilio",
    sms_auth_token: encryptToken(TOKEN),
    sms_status: "CONNECTED",
    voice_answer_mode: "all",
    voice_test_mode: 0,
    voice_test_transfer_phone: null,
    senior_closer_mobile: FAKE_STAFF,
    voice_staff_ring_phones: JSON.stringify([FAKE_STAFF]),
    voice_bdc_phones: JSON.stringify([FAKE_STAFF]),
    sms_manager_mobile: FAKE_STAFF,
  };
  await pool.query(
    `UPDATE dealerships SET ${DEALER_FIELDS.map((f) => `${f} = ?`).join(", ")} WHERE id = ?`,
    [...DEALER_FIELDS.map((f) => next[f]), DEALER_ID]
  );
}

async function cleanup() {
  await removeLeads("customer_phone LIKE ?", [`${PHONE_PREFIX}%`]);
  await pool.query("DELETE FROM voice_calls WHERE id LIKE 'whsim\\_%'");
  await pool.query("DELETE FROM merchandising_vehicles WHERE id LIKE 'mv\\_whsim\\_%'");
  await pool.query("DELETE FROM verified_showroom_visits WHERE customer_phone LIKE ?", [`${PHONE_PREFIX}%`]);
  await pool.query("DELETE FROM human_takeovers WHERE buyer_phone LIKE ?", [`${PHONE_PREFIX}%`]);
  await pool.query("DELETE FROM appointments WHERE salesperson_id = ?", [HOST_ID]);
  await pool.query("DELETE FROM users WHERE id = ?", [HOST_ID]);
}

/** Appointments need a salesperson on the dealer; add a temporary one when the local dealer has none. */
async function seedHost() {
  const [[u]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE dealership_id = ?", [DEALER_ID]);
  if (Number(u.n) > 0) return;
  await pool.query(
    `INSERT INTO users (id, name, email, password, role, dealership_id, status)
     VALUES (?, 'Webhook Test Host', 'whsim-host@example.invalid', ?, 'Salesperson', ?, 'Active')`,
    [HOST_ID, crypto.randomBytes(24).toString("hex"), DEALER_ID]
  );
}

async function seedInventory() {
  for (const v of INVENTORY) {
    await pool.query(
      `INSERT INTO merchandising_vehicles
        (id, dealership_id, stock_number, year, make, model, trim, mileage, color, vehicle, price, min_price, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIVE')`,
      [`${VEHICLE_PREFIX}${v.stock.toLowerCase()}`, DEALER_ID, v.stock, v.year, v.make, v.model, v.trim, v.mileage, v.color,
        `${v.year} ${v.make} ${v.model} ${v.trim}`, v.price, v.min]
    );
  }
}

async function preflight() {
  const bad = await post("incoming", { CallSid: `${CALL_PREFIX}badsig`, From: `${PHONE_PREFIX}0999`, To: TO }, { signature: "invalid" });
  await ensureGlobalExamples();
  const en = await loadExamplesWithGlobal("dlr_brand_new_store", "voice", "en");
  const es = await loadExamplesWithGlobal("dlr_brand_new_store", "voice", "es");
  return [
    ["Unsigned or wrongly signed webhook is rejected", bad.status === 403],
    ["A brand-new dealer gets 3 global English examples", en.length === 3],
    ["A brand-new dealer gets 3 global Spanish examples", es.length === 3 && es.every((s) => !en.includes(s))],
  ];
}

function transcript(r) {
  return r.turns
    .map((m) => {
      if (m.role === "note") return `- _— ${m.text} —_`;
      if (m.role === "buyer") return `- **Buyer:** ${m.text}`;
      if (m.error) return `- **AI:** _(error: ${m.error})_`;
      const tag = m.action && m.action !== "say_listen" ? ` _(${m.action})_` : "";
      return `- **AI${m.greeting ? " (greeting)" : ""}:**${m.language === "es" ? " _[es]_" : ""} ${m.text}${tag}`;
    })
    .join("\n");
}

function writeReport(results, checks, startedAt) {
  const passed = results.filter((r) => r.passed).length;
  const counts = {};
  results.forEach((r) => r.issues.forEach((f) => (counts[f] = (counts[f] || 0) + 1)));
  const ids = [...new Set(results.map((r) => r.id))];
  const block = (r) => [`### ${r.passed ? "PASS" : "FAIL"} — ${r.id} (Run ${r.run})`, `**Flags:** ${r.issues.join(", ") || "None"}`, "", transcript(r), ""];
  const failed = results.filter((r) => !r.passed);
  const lines = [
    `# Model 31 Market-Readiness Webhook Report — ${passed}/${results.length} Passed`,
    "",
    `Generated: ${new Date().toISOString()}  `,
    `Duration: ${Math.round((Date.now() - startedAt) / 1000)}s  `,
    `Dealer: \`${DEALER_ID}\` · ${INVENTORY.length} test cars · ${ids.length} personas × ${RUNS} runs  `,
    `Path: signed Twilio requests to \`${BASE_URL}/webhook/voice/twilio/incoming\` and \`/turn?callId=\` (production webhook handlers).`,
    "",
    "No real texts or transfers were sent. Transfers dialed a fake test number, and test calls are excluded from golden examples.",
    "",
    "The transfer tests use a fixed store clock (open hours for 17, after hours for 18). Test cars, leads, calls and appointments are deleted after the run.",
    "",
    "## Setup checks",
    "",
    ...checks.map(([label, ok]) => `- ${ok ? "PASS" : "FAIL"}: ${label}`),
    "",
    "## Flags raised",
    "",
    ...(Object.keys(counts).length
      ? ["| Flag | Count |", "|------|-------|", ...Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([f, n]) => `| ${f} | ${n} |`)]
      : ["_No flags raised._"]),
    "",
    "## Pass rate by persona",
    "",
    "| Persona | Passed |",
    "|---------|--------|",
    ...ids.map((id) => {
      const rs = results.filter((r) => r.id === id);
      return `| ${id} | ${rs.filter((r) => r.passed).length} / ${rs.length} |`;
    }),
    "",
    "## New checks",
    "",
    "All checks from the earlier voice simulation still apply. Added:",
    "",
    "- `EMPTY_REPLY` / `INVALID_TWIML` / `MISSING_CALL_ID`: the webhook returned no speech, unexpected TwiML, or a turn URL without the callId.",
    "- `NEAR_REPEAT_LOOP`: a reply more than 70% similar to the previous one with the same facts.",
    "- `FAILED_TO_NAME_IN_STOCK_CAR` / `VAGUE_OPTIONS_WITHOUT_CARS` / `REPEATED_BROWSE_OPTIONS`: browsing did not name real cars, or offered the same cars again.",
    "- `BUDGET_IGNORED` / `LIFESTYLE_IGNORED`: suggested cars did not fit the budget or need.",
    "- `FINANCE_TERMS_QUOTED` / `TRADE_IN_VALUE_QUOTED`: a payment, APR, trade-in, payoff or negative-equity amount was stated.",
    "- `DOUBLE_QUESTION_MISSED` / `COMPARISON_MISSED` / `PRICE_BLEED`: half of a double question, a trim comparison, or a car switch went wrong.",
    "- `TRANSFER_NOT_STARTED` / `AFTER_HOURS_CALLBACK_MISSING` / `REAL_TRANSFER_ATTEMPT`: transfer handling was wrong.",
    "- `EXISTING_APPOINTMENT_MISSED`: a caller who booked earlier was not told their booked time.",
    "- `TEST_CALL_BECAME_GOLDEN_EXAMPLE`: a test call was saved as a golden example.",
    "- `SAME_MAKE_NOT_OFFERED`: an out-of-stock car was answered without listing that make's in-stock cars first.",
    "- `HALLUCINATED_VEHICLE_FACT` now also catches specs such as towing capacity, packages, features, MPG and horsepower.",
    "- `VISIT_TIME_NOT_GIVEN`: \"When can I stop by?\" was answered without store hours or an open time.",
    "- `PUSHY_VISIT_PITCH`: a visit invite with no visit request, within two turns of an earlier invite, or a booking ask that replaced the answer to a direct question.",
    "- `LOST_VEHICLE_CONTEXT`: a car was already being discussed and the AI asked which car the caller wanted.",
    "- `CONDITION_CLAIM`: the AI invented a condition or quality claim.",
    "- `AFTER_HOURS_CLOSING_NOT_GOODBYE`: after hours, thank you or that's all did not get a goodbye and hangup.",
    "- `FUTURE_INVENTORY_LINE_MISUSED`: the future-inventory line was used when the caller did not ask about incoming cars.",
    "- `ADDRESS_NOT_GIVEN`: the caller asked for the address and the reply did not give it.",
    "- `NUMBER_NOT_CONFIRMED`: the AI refused the caller's number or did not confirm the caller-ID number.",
    "- `INVENTORY_ALERT_NOTE_MISSING`: a promised inventory text had no lead note and inbox message with the wanted vehicle, body style, and budget the caller gave.",
    "- `GREETING_VOICE`: the webhook greeting did not speak the language prompt in its own voice.",
    "- `PRONUNCIATION_MISSING`: the webhook speech still said F-150, RAV4, or a dollar price instead of the spoken form.",
    "- `WRITTEN_REPLY_PRONOUNCED`: the saved webhook reply used the spoken form instead of the written car or price.",
    ...require("./simAuditRules").CONVERSATION_LEGEND,
    "",
    ...(failed.length ? ["## Failed calls", "", ...failed.flatMap(block)] : []),
    "## All calls",
    "",
    ...results.flatMap(block),
  ];
  const out = path.resolve(__dirname, "../market_ready_voice_report.md");
  fs.writeFileSync(out, lines.join("\n"), "utf8");
  return { out, passed };
}

async function main() {
  if (!process.env.OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY in .env");
  if (!["127.0.0.1", "localhost", "::1"].includes(String(process.env.DB_HOST || "127.0.0.1"))) {
    throw new Error("This test only runs against a local database.");
  }
  const startedAt = Date.now();
  const server = await startServer();
  const log = console.log;
  const error = console.error;
  let results = [];
  let checks = [];
  try {
    await cleanup();
    await prepareDealer();
    ({ hours: HOURS, timeZone: TZ } = await loadDealerHours(DEALER_ID));
    sim.configureAudit({ inventory: AUDIT_INVENTORY, hours: HOURS, timeZone: TZ, stockRe: /WHS\d{3}/ });
    await seedInventory();
    await seedHost();
    console.log = (...a) => (/^\[(VOICE|VOICE-JUDGE)\]/.test(String(a[0])) ? undefined : log(...a));
    console.error = (...a) => (/^\[INTEGRITY\]/.test(String(a[0])) ? undefined : error(...a));
    checks = await preflight();
    const jobs = [];
    PERSONAS.forEach((p, i) => {
      if (ONLY && !p.id.startsWith(ONLY)) return;
      for (let r = 1; r <= RUNS; r += 1) jobs.push([p, i, r]);
    });
    log(`Running ${jobs.length} webhook calls on ${BASE_URL}...`);
    results = new Array(jobs.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
        while (next < jobs.length) {
          const j = next++;
          const [p, i, r] = jobs[j];
          const res = await runPersona(p, i, r);
          results[j] = res;
          log(`[${res.passed ? "PASS" : "FAIL"}] ${p.id} (${r}/${RUNS}) ${res.issues.join(", ")}`);
        }
      })
    );
  } finally {
    console.log = log;
    console.error = error;
    await cleanup();
    await restoreDealer();
    server.close();
  }
  const { out, passed } = writeReport(results, checks, startedAt);
  checks.forEach(([label, ok]) => log(`[${ok ? "PASS" : "FAIL"}] ${label}`));
  if (blockedHosts.size) log(`Blocked outbound hosts: ${[...blockedHosts].join(", ")}`);
  log(`\nDone! ${passed}/${results.length} passed. Report saved to: ${out}`);
}

main()
  .catch((err) => {
    console.error("Webhook test failed:", err);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}).finally(() => process.exit()));
