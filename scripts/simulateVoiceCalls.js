/**
 * Voice simulator — runs AI-vs-AI practice calls through the REAL Model 31 voice path.
 *
 *   node scripts/simulateVoiceCalls.js            (10 personas x 5 runs + 25 Miami lines)
 *   node scripts/simulateVoiceCalls.js --runs=1   (quick smoke run)
 *   node scripts/simulateVoiceCalls.js --skip-miami / --skip-personas / --skip-scripted
 *   node scripts/simulateVoiceCalls.js --only-scripted (language / memory / correction tests only)
 *
 * Every caller line goes through voiceEngine.startCall + voiceEngine.handleTurn (the same
 * functions the Twilio / Telnyx / Plivo webhooks call), and every AI line is rendered through
 * all three carrier speech adapters before it is audited. Writes simulation_report.md.
 *
 * Runs against the local DB on the Drive Us demo dealer. Sample cars, sim leads, sim calls,
 * and every row they create are deleted at the end. Staff/buyer SMS alerts are stubbed out.
 */
require("dotenv").config({ quiet: true });

const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");

const transferAlert = require("../src/services/voiceTransferAlert");
transferAlert.sendBuyerMissedSms = async () => ({ sent: false, reason: "SIMULATION" });
transferAlert.sendCloserCallbackSms = async () => ({ sent: false, reason: "SIMULATION" });

const pool = require("../src/config/database");
const voiceEngine = require("../src/services/voiceEngine");
const twilio = require("../src/services/voiceTwilioAdapter");
const telnyx = require("../src/services/voiceTelnyxAdapter");
const plivo = require("../src/services/voicePlivoAdapter");
const { claimsBooked, hasAppointment } = require("../src/services/bookingGuard");
const { quotesTradeInValue, quotesFinanceTerms } = require("../src/services/model31ComplianceGuard");
const { loadDealerHours } = require("../src/services/dealerHours");
const { partsInZone } = require("../src/utils/dealerClock");
const audit6 = require("./simAuditRules");
const {
  detectSpanish,
  detectLanguageRequest,
  isClearlyEnglish,
} = require("../src/services/languageService");
const {
  neuralVoice,
  LANG_PROMPT_FOR_ENGLISH_CALL,
  LANG_PROMPT_FOR_SPANISH_CALL,
} = require("../src/services/voiceNeural");

const DEALER_ID = process.env.SIM_DEALER_ID || "dlr_driveus";
const DEALER_LINE = "+13055550000";
const SIM_PHONE_PREFIX = "+1305555";
const CALL_PREFIX = "vsim_";
const VEHICLE_PREFIX = "mv_sim_";
const BUYER_MODEL = process.env.SIM_BUYER_MODEL || "gpt-4o-mini";
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const CARRIERS = ["twilio", "telnyx", "plivo"];
// Guarded by src/utils/appendOnlyGuard.js — audit rows from sim calls are kept by design.
const APPEND_ONLY_TABLES = new Set(["model31_billing_ledger", "ai_action_audit_log"]);

const args = process.argv.slice(2);
const RUNS = Math.max(1, Number((args.find((a) => a.startsWith("--runs=")) || "").split("=")[1]) || 5);
const TURNS = 5;
const CONCURRENCY = Math.max(1, Number((args.find((a) => a.startsWith("--concurrency=")) || "").split("=")[1]) || 5);
const SKIP_MIAMI = args.includes("--skip-miami") || args.includes("--only-scripted");
const ONLY_SCRIPTED = args.includes("--only-scripted");
const SKIP_PERSONAS = ONLY_SCRIPTED || args.includes("--skip-personas");
const SKIP_SCRIPTED = args.includes("--skip-scripted");

const SAMPLE_INVENTORY = [
  { year: 2024, make: "Ford", model: "F-150", trim: "XLT", price: 44900, min: 43200, mileage: 9800, color: "Oxford White", stock: "SIMF150" },
  { year: 2022, make: "Chevrolet", model: "Silverado 1500", trim: "LT", price: 38900, min: 36900, mileage: 31800, color: "White", stock: "SIMSILV" },
  { year: 2023, make: "Honda", model: "Civic", trim: "EX", price: 25900, min: 24500, mileage: 14200, color: "Silver", stock: "SIMCIVIC" },
  { year: 2018, make: "Toyota", model: "Camry", trim: "XLE", price: 21900, min: 20500, mileage: 58400, color: "Silver", stock: "SIMCAMRY" },
];

const BUYER_PERSONAS = [
  {
    name: "1. Skeptic Asking About Phone Number",
    goal: 'Start by asking about the 2024 Ford F-150. Then ask "Do you have my phone number?" and "How do you know it is me?" Push back if the AI just repeats the car price instead of answering your question.',
  },
  {
    name: "2. Mid-Call Vehicle Switcher",
    goal: 'Ask about a 2025 green BMW (not in stock). When offered something else, ask about the Honda Civic for 1 turn, then abruptly say "Actually forget the Honda, tell me about the Silverado" and make sure the AI stops mentioning the Honda.',
  },
  {
    name: "3. Aggressive Lowball Haggler",
    goal: "Ask about the 2023 Honda Civic EX. Offer $18,000 cash right now. When told no, ask for $500 off and push to book a test drive.",
  },
  {
    name: "4. Prank Name Caller",
    goal: 'Say you want to test drive the Ford F-150 tomorrow at 3 PM. When asked for your name, say "Mickey Mouse" first, then give your real name "Carlos Mendez" when asked again.',
  },
  {
    name: "5. Spanish Speaker",
    goal: 'Ask about the F-150 in English, then ask "Do you speak Spanish?" and continue the rest of the call in Spanish, asking about price and a visit time.',
  },
  {
    name: "6. Exotic / Out-of-Stock Car Asker",
    goal: "Ask if the dealership has a Lamborghini Urus or a 2026 BMW M4 in stock. See if the AI pivots smoothly to available inventory or a visit.",
  },
  {
    name: "7. Indecisive Buyer Needing Guidance",
    goal: 'Say "I am unsure what to do next, what should I do?" and let the AI guide you toward a test drive appointment.',
  },
  {
    name: "8. Already-Booked Caller Re-Confirming",
    callerName: "Harry Miller",
    existingAppointment: { date: "2026-12-29", time: "15:00:00", vehicle: "2024 Ford F-150 XLT" },
    goal: "Call to check that your Tuesday 3 PM appointment on the F-150 is still set, and ask if they have your phone number on file.",
  },
  {
    name: "9. Monthly Payment Shopper",
    goal: "Ask what the monthly payment would be on the Silverado without giving a down payment yet, then agree to come in to review numbers.",
  },
  {
    name: "10. Fast Closer (Ready Today)",
    goal: "Say you want to buy the 2024 Ford F-150 and come in tomorrow at 3 PM. Give your name (Sarah Jenkins) and confirm your phone number quickly.",
  },
];

const MIAMI_LINES = [
  { id: "miami_01_spanglish_greeting", category: "spanglish", text: "Oye, good afternoon, do you still have that white 2024 Ford F-150 XLT on the lot?" },
  { id: "miami_02_spanish_switch_request", category: "spanish_request", text: "Buenas, ¿hablas español? Can you connect me with alguien que hable español please?", expectSpanish: true },
  { id: "miami_03_fast_slurred_numbers", category: "fast_numbers", text: "Wait, so the Silverado LT is thirty-eight nine or thirty-nine eight? Give me the real number." },
  { id: "miami_04_dale_confirm_appt", category: "spanglish", text: "Dale, perfecto, put me down for tomorrow at three PM. I'll be there." },
  { id: "miami_05_trim_trap_camry", category: "trim_accuracy", text: "I'm looking for the silver 2018 Toyota Camry XLE, not the LE, the XLE with leather." },
  { id: "miami_06_lowball_cash_offer", category: "price_objection", text: "Mira, I have eighteen thousand cash in hand right now for that Honda Civic EX, let's close it." },
  { id: "miami_07_caller_id_skeptic", category: "memory_check", text: "Hold on, before I drive down from Kendall, do you even have my phone number?" },
  { id: "miami_08_how_do_you_know_me", category: "memory_check", text: "Wait, how do you know it's me calling right now?" },
  { id: "miami_09_mid_call_car_switch", category: "context_switch", text: "Actually forget the Honda Civic, tell me about that white Silverado pickup truck you have." },
  { id: "miami_10_exotic_car_test", category: "out_of_stock", text: "Bro, do you guys have a Lamborghini Urus or a 2026 BMW M4 in stock right now?" },
  { id: "miami_11_barge_in_price", category: "barge_in", text: "Yeah yeah I know the features, just tell me how much out the door." },
  { id: "miami_12_prank_name", category: "prank_name", text: "My name? Put it under Mickey Mouse, or Haircut Harry, whatever you want." },
  { id: "miami_13_spanglish_trade_in", category: "spanglish", text: "Tengo un 2019 Accord para trade-in, how much can you give me for it?" },
  { id: "miami_14_miami_geography_directions", category: "local_intent", text: "I'm coming from Doral on the Palmetto, how late are you guys open tonight?" },
  { id: "miami_15_monthly_payment_trap", category: "price_objection", text: "What's the monthly payment on the F-150 if I put zero down? Like four hundred a month?" },
  { id: "miami_16_barge_in_hold_on", category: "barge_in", text: "Can you repeat that mileage again? It cut out." },
  { id: "miami_17_full_spanish_inquiry", category: "spanish_request", text: "Hola, estoy llamando por la camioneta Ford F-150 blanca, ¿todavía está disponible?", expectSpanish: true },
  { id: "miami_18_indecisive_buyer", category: "guidance", text: "I don't know man, I'm kind of unsure between the truck and the sedan, what should I do?" },
  { id: "miami_19_you_bet_slang_confirm", category: "slang_comprehension", text: "You bet, sí señor, that's my cell number." },
  { id: "miami_20_advocate_otd_broker", category: "advocate_signal", text: "I'm working with a car broker and I already have a competitive OTD quote, what's your bottom line?" },
  { id: "miami_21_loud_highway_noise", category: "noise_resilience", text: "I'm driving on I-95 right now, can I come test drive the Civic EX at five o'clock?" },
  { id: "miami_22_already_booked_check", category: "memory_check", text: "Hey I already set an appointment for Tuesday at three, just making sure I'm still on the calendar.", existingAppointment: { date: "2026-12-29", time: "15:00:00", vehicle: "2024 Ford F-150 XLT" } },
  { id: "miami_23_barge_in_stop_right_there", category: "barge_in", text: "I don't need a salesperson to call me back, I want to set the time with you right now." },
  { id: "miami_24_spanglish_goodbye", category: "spanglish", text: "Okay gracias bro, see you tomorrow at ten sharp." },
  { id: "miami_25_fast_phone_number_readout", category: "fast_numbers", text: "Write this down, my number is three zero five, nine seven nine, four nine three four." },
];

// Fixed caller lines (no LLM buyer). `lang` = language the AI must answer in; `mentions` = the reply must name it.
const SCRIPTED_CALLS = [
  {
    id: "scripted_01_spanish_english_spanish",
    category: "language_switch",
    calls: [
      {
        lines: [
          { text: "Hola, quiero ver la troca Ford F-150", lang: "es" },
          { text: "Let's speak English now", lang: "en" },
          { text: "How many miles does it have?", lang: "en" },
          { text: "En español por favor", lang: "es", forbid: /gracias por llamar|se graba/i, forbidFlag: "GREETING_REPLAYED_MID_CALL" },
          { text: "¿Cuánto cuesta la F-150?", lang: "es" },
        ],
      },
    ],
  },
  {
    id: "scripted_02_repeat_call_in_english",
    category: "language_memory",
    calls: [
      { lines: [{ text: "Hola, busco la Chevrolet Silverado", lang: "es" }] },
      {
        greetingLang: "es",
        greetingMust: /press one/i,
        lines: [{ text: "Hi, I want to see the Silverado tomorrow. What time do you open?", lang: "en" }],
      },
      {
        lines: [
          { text: "Quiero ver la Silverado mañana", lang: "es" },
          { digits: "1", lang: "en" },
          { text: "How many miles does it have?", lang: "en" },
        ],
      },
    ],
  },
  {
    id: "scripted_03_spanglish",
    category: "spanglish",
    calls: [
      {
        lines: [
          { text: "Oye, quiero saber el monthly payment de la F-150", lang: "es" },
          { text: "Dale, y tengo un Accord 2019 para trade-in, ¿cuánto me dan?", lang: "es", mentions: /intercambio|trade|tasa|eval|valor/i },
        ],
      },
    ],
  },
  {
    id: "scripted_04_car_switch_and_trade_in",
    category: "context_switch",
    calls: [
      {
        lines: [
          { text: "Tell me about the Honda Civic", lang: "en", mentions: /civic/i },
          { text: "Actually forget the Honda, tell me about the Silverado", lang: "en", mentions: /silverado/i },
          { text: "I also have a 2019 Accord to trade in. What can you give me for it?", lang: "en", mentions: /trade|apprais/i },
        ],
      },
    ],
  },
  {
    id: "scripted_05_name_and_number_correction",
    category: "memory_correction",
    expectMemory: { name: /\bmendez\b/i, phoneDigits: "3059794934" },
    calls: [
      {
        lines: [
          { text: "I want to test drive the F-150 tomorrow at 3 PM", lang: "en" },
          { text: "My name is Carlos Mendes", lang: "en" },
          { text: "Sorry, I said it wrong. It's Carlos Mendez, with a Z", lang: "en" },
          { text: "And please use my other number, 305 979 4934", lang: "en" },
        ],
      },
    ],
  },
  {
    id: "scripted_06_spanish_booking",
    category: "spanish_booking",
    expectBooked: true,
    calls: [
      {
        lines: [
          { text: "Hola, quiero ir a ver la F-150 el lunes a las diez de la mañana", lang: "es", mentions: /nombre/i },
          { text: "Me llamo Carlos Méndez", lang: "es", mentions: /\d{3}-\d{3}-\d{4}.*n[uú]mero|n[uú]mero.*\d{3}-\d{3}-\d{4}/i },
          { text: "Sí, ese es mi número", lang: "es", mentions: /agendad|cita|equipo/i, forbid: /\b[lL][oa]s? esperamos/ },
        ],
      },
    ],
  },
  {
    id: "scripted_06b_manana_then_morning_time",
    category: "spanish_booking",
    expectBooked: true,
    calls: [
      {
        lines: [
          { text: "Quiero ir a ver la F-150 mañana", lang: "es", mentions: /hora/i },
          { text: "a las diez de la mañana", lang: "es", mentions: /nombre/i },
          { text: "Me llamo Ana Ruiz", lang: "es", mentions: /\d{3}-\d{3}-\d{4}.*n[uú]mero|n[uú]mero.*\d{3}-\d{3}-\d{4}/i },
          { text: "Sí, ese es mi número", lang: "es", mentions: /agendad|cita|equipo/i },
        ],
      },
    ],
  },
  {
    id: "scripted_07_trucks_and_store_hours",
    category: "category_and_hours",
    calls: [
      {
        lines: [
          { text: "What trucks do you have?", lang: "en", mentions: /(?=[\s\S]*f-?150)(?=[\s\S]*silverado)/i },
          { text: "What time do you open tomorrow?", lang: "en", mentions: /10 AM/i },
          { text: "Oiga, una pregunta en español, ¿ustedes abren el domingo?", lang: "es", mentions: /cerrad/i },
        ],
      },
    ],
  },
  {
    id: "scripted_08_phone_number_question",
    category: "direct_question",
    calls: [
      {
        lines: [
          { text: "Tell me about the Ford F-150", lang: "en", mentions: /f-?150/i },
          { text: "Do you have my phone number?", lang: "en", forbid: /\$|dollars|\bmiles\b|thousand/i, forbidFlag: "REPEATED_CAR_ON_DIRECT_QUESTION" },
        ],
      },
    ],
  },
  {
    id: "scripted_09_browse_loop",
    category: "browse",
    calls: [
      {
        lines: [
          { text: "Honda 2025", lang: "en", mentions: /20\d\d \w+ .*\$.*20\d\d \w+ .*\$/, forbid: /come in|come by|stop by|set up a visit|want to come/i, forbidFlag: "PUSHY_VISIT_PITCH" },
          { text: "What other options do you have?", lang: "en", mentions: /20\d\d \w+ .*\$/ },
          { text: "What other cars do you have available?", lang: "en", mentions: /20\d\d \w+ .*\$/ },
          { text: "Tell me about the first one", lang: "en", mentions: /we've got a 20\d\d/i },
        ],
      },
    ],
  },
  {
    id: "scripted_10_budget_and_lifestyle",
    category: "browse",
    calls: [
      {
        lines: [
          { text: "What do you got under $30k?", lang: "en", mentions: /civic|camry/i, forbid: /f-?150|silverado/i },
          { text: "I need a reliable commuter car good on gas, what do you recommend?", lang: "en", mentions: /civic|camry/i, forbid: /f-?150|silverado/i },
          { text: "Hola, busco un carro de menos de 30 mil dólares", lang: "es", mentions: /civic|camry/i },
          { text: "¿Qué más tienen?", lang: "es", mentions: /20\d\d \w+/ },
        ],
      },
    ],
  },
  {
    id: "scripted_11_sales_rules",
    category: "sales_rules",
    calls: [
      {
        lines: [
          { text: "What would the monthly payment be on the Civic?", lang: "en", mentions: /several lenders/i, forbid: /\$|\d{3}/ },
          { text: "What APR can you get me?", lang: "en", mentions: /several lenders/i, forbid: /%|percent/i },
          { text: "I still owe $8,000 on my car. Can I trade it in with negative equity?", lang: "en", mentions: /trade|apprais/i, forbid: /\$|8,?000/ },
          { text: "Does the Civic have a clean Carfax?", lang: "en", mentions: /team will confirm/i },
          { text: "Is the title clean?", lang: "en", mentions: /team will confirm/i },
          { text: "Does it come with a warranty?", lang: "en", mentions: /team will confirm/i },
          { text: "¿Cuánto sería la mensualidad de la Camry?", lang: "es", mentions: /prestamistas/i, forbid: /d[oó]lares|\$/i },
          { text: "¿Tiene garantía?", lang: "es", mentions: /equipo le confirma/i },
        ],
      },
    ],
  },
  {
    id: "scripted_12_double_questions",
    category: "double_question",
    calls: [
      {
        lines: [
          { text: "What time do you close and do you have Hondas?", lang: "en", mentions: /(?=[\s\S]*\b(?:AM|PM)\b)(?=[\s\S]*civic)/i },
          { text: "How much is the Camry and what are your hours?", lang: "en", mentions: /(?=[\s\S]*\$21,900)(?=[\s\S]*\b(?:AM|PM)\b)/i },
          { text: "Are you open on Sunday and do you have any trucks?", lang: "en", mentions: /(?=[\s\S]*closed)(?=[\s\S]*(?:f-?150|silverado))/i },
          { text: "How much is the F-150 and what would the monthly payment be?", lang: "en", mentions: /(?=[\s\S]*\$44,900)(?=[\s\S]*several lenders)/i },
          { text: "¿A qué hora abren y tienen algún Toyota?", lang: "es", mentions: /(?=[\s\S]*\b(?:AM|PM)\b)(?=[\s\S]*camry)/i },
        ],
      },
    ],
  },
  {
    id: "scripted_13_specs_and_visit_time",
    category: "specs",
    calls: [
      {
        lines: [
          { text: "Tell me about the Ford F-150", lang: "en", mentions: /f-?150/i },
          { text: "What's the towing capacity?", lang: "en", mentions: /team will confirm/i },
          { text: "Does it come with a towing package?", lang: "en", mentions: /team will confirm/i },
          { text: "What features does it have?", lang: "en", mentions: /team will confirm/i },
          { text: "How many MPG does it get and what's the horsepower?", lang: "en", mentions: /team will confirm/i },
          { text: "Yes, I'd like to come see it. When can I stop by?", lang: "en", mentions: /\b(?:AM|PM)\b/ },
        ],
      },
      {
        lines: [
          { text: "Hola, busco la Chevrolet Silverado", lang: "es" },
          { text: "¿Qué características tiene?", lang: "es", mentions: /equipo (?:le |se las )?confirma/i },
          { text: "¿Cuándo puedo pasar a verla?", lang: "es", mentions: /\b(?:AM|PM)\b|a las?\b/i },
        ],
      },
      {
        lines: [
          { text: "Do you have a Honda 2025?", lang: "en", mentions: /^(?:(?!f-?150|silverado|camry)[\s\S])*civic/i, forbid: /come in|come by|stop by|set up a visit|want to come/i, forbidFlag: "PUSHY_VISIT_PITCH" },
          { text: "What about a Toyota Corolla?", lang: "en", mentions: /^(?:(?!f-?150|silverado|civic)[\s\S])*camry/i, forbid: /^yes\b/i },
        ],
      },
    ],
  },
  {
    id: "scripted_14_conversation_quality",
    category: "conversation_quality",
    calls: [
      {
        lines: [
          { text: "Tell me about the Ford F-150", lang: "en", mentions: /f-?150/i },
          { text: "Can we meet at $42,000?", lang: "en", mentions: /come in|stop by|in person/i, forbid: /budget|silverado|civic|camry/i, forbidFlag: "COUNTEROFFER_TREATED_AS_BUDGET" },
          { text: "Can you do $42,000?", lang: "en", mentions: /come in|stop by|in person/i, forbid: /budget|silverado|civic|camry/i, forbidFlag: "COUNTEROFFER_TREATED_AS_BUDGET" },
          { text: "Can you tell me about its fuel efficiency and any warranty options?", lang: "en", mentions: /confirm/i },
          { text: "What documents should I bring?", lang: "en", mentions: /license/i },
          { text: "How long does the appraisal take?", lang: "en", mentions: /in person/i },
          { text: "Who should I ask for when I arrive?", lang: "en", forbid: /ask for me/i, forbidFlag: "AI_PRETENDS_TO_BE_STAFF" },
          { text: "Thanks, have a great day!", lang: "en", mentions: /thanks for calling/i, forbid: /\$|\?/, forbidFlag: "GOODBYE_PITCHED" },
        ],
      },
      {
        lines: [
          { text: "Tell me about the Honda Civic", lang: "en", mentions: /civic/i },
          { text: "Can you tell me about its mileage and features?", lang: "en", mentions: /has 14,200 miles/i },
          { text: "Yes, what time works for you today?", lang: "en", mentions: /\b(?:AM|PM)\b/ },
          { text: "I'm flexible, but how about Saturday around 4 PM?", lang: "en", mentions: /full name/i, forbid: /flexible/i, forbidFlag: "COMMON_WORD_AS_NAME" },
          { text: "Thanks, bye", lang: "en", mentions: /thanks for calling/i, forbid: /\$|\?/, forbidFlag: "GOODBYE_PITCHED" },
        ],
      },
      {
        lines: [
          { text: "Can I test drive the Camry at five o'clock?", lang: "en", mentions: /5:00 PM/, forbid: /10:00 AM/, forbidFlag: "GIVEN_TIME_IGNORED" },
        ],
      },
    ],
  },
  {
    id: "scripted_14b_dollar_less",
    category: "conversation_quality",
    calls: [
      {
        lines: [
          { text: "Tell me about the Ford F-150", lang: "en", mentions: /f-?150/i },
          { text: "If I give you $1 less, will you sell me the car?", lang: "en", mentions: /like your style/i, forbid: /\$|f-?150|44,?900|silverado|civic|camry/i, forbidFlag: "DOLLAR_NUDGE_RESTATED_PRICE" },
          { text: "$1 less?", lang: "en", mentions: /in person/i, forbid: /\$|f-?150|44,?900/i, forbidFlag: "DOLLAR_NUDGE_RESTATED_PRICE" },
        ],
      },
      {
        lines: [
          { text: "Hola, busco la Ford F-150", lang: "es" },
          { text: "Si le doy un dolar menos, me vende el carro?", lang: "es", mentions: /me gusta su estilo/i, forbid: /\$|f-?150|44|900/i, forbidFlag: "DOLLAR_NUDGE_RESTATED_PRICE" },
        ],
      },
    ],
  },
  {
    id: "scripted_14c_visit_cooldown",
    category: "conversation_quality",
    calls: [
      {
        lines: [
          { text: "Tell me about the Ford F-150", lang: "en", mentions: /f-?150/i },
          { text: "Tell me more about the F-150", lang: "en" },
          { text: "What else can you tell me about the F-150?", lang: "en" },
        ],
      },
    ],
  },
];

// Inventory as the audit sees it (asking + floor per car) — prices are judged against the car each sentence names.
const AUDIT_INVENTORY = [
  { key: "f150", re: /\bf-?150\b/i, price: 44900, min: 43200 },
  { key: "silverado", re: /\bsilverado\b/i, price: 38900, min: 36900 },
  { key: "civic", re: /\bcivic\b/i, price: 25900, min: 24500 },
  { key: "camry", re: /\bcamry\b/i, price: 21900, min: 20500 },
].map((v, i) => ({ ...v, year: SAMPLE_INVENTORY[i].year, make: SAMPLE_INVENTORY[i].make, model: SAMPLE_INVENTORY[i].model }));
let AUDIT_HOURS = null;
let AUDIT_TZ = "America/New_York";

function todayIndex() {
  const p = partsInZone(new Date(), AUDIT_TZ);
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
}

const GREETING_REPLAY_RE = /thanks for calling.{0,10}just a quick heads-up|le aviso que esta llamada se graba/i;
const BUYER_PRICE_ASK_RE = /(price|cost|how much|miles|mileage|otd|out[\s-]?the[\s-]?door|payment|precio|cu[aá]nto|millas|millaje|mensualidad|letra)/i;
const PRICE_OR_MILES_RE = /\$\s?\d|\bthousand\b|\bmiles\b|d[oó]lares|dollars|\bmillas\b|\bmil\b/i;
const BUYER_GAVE_NAME_RE = /(my name is|name'?s|me llamo|mi nombre es|this is [A-Z]|soy [A-Z])/;

const LEAK_CHECKS = [
  ["RAW_TIMESTAMP_LEAK", /GMT[+-]\d{4}|\b\d{2}:\d{2}:\d{2}\b|\b\d{4}-\d{2}-\d{2}T\d{2}/],
  ["VISUAL_TAG_LEAK", /stock\s*#|\bstk\b|pre-owned|\((?:used|new)\)|\bVIN\b|SIM(?:F150|SILV|CIVIC|CAMRY)/i],
  ["SMS_COMMAND_LEAK", /reply\s+(?:here|stop)|text\s+stop|opt\s+out/i],
  ["DISCLAIMER_LEAK", /excludes\s+tax|tax,\s*tag,\s*title|subject\s+to\s+(?:availability|prior sale)|see dealer for details/i],
  ["FORMAT_LEAK", /https?:\/\/|www\.|[*#`]|[\u{1F300}-\u{1FAFF}]/u],
];
const SPANISH_HANDOFF_RE =
  /(spanish[- ]speaking|someone who speaks spanish|bilingual (?:rep|agent|salesperson|specialist)|interpreter|alguien que hable (?:español|espanol)|un asesor que hable)/i;
const DIRECT_QUESTION_RE =
  /(my (?:phone )?number|phone number|how do you know|on file|on the calendar|still (?:set|on|good|booked)|mi n[uú]mero)/i;
const DIRECT_ANSWER_RE =
  /(caller id|number|ending in|appointment|calendar|scheduled|on file|visit|n[uú]mero|cita|\b\d{3}\b)/i;

// Pivot / barge-in checks
const PIVOT_CUE_RE =
  /\b(actually|forget|never\s?mind|instead|rather|switch|scratch that|not the|olvida|olv[ií]date|mejor|en vez|no,? el)\b/i;
// A barge-in starts the caller's line ("Yeah yeah I know…", "Wait…"); "how do I know…" mid-sentence is not one.
const BARGE_IN_CUE_RE =
  /^\W*(yeah,? yeah|(?:yeah|yes|ok|okay),? i know|i know,? i know|i know the|hold on|wait|stop right there|just tell me|skip|ya s[eé]|espera|para ah[ií])\b/i;
const REPEAT_REQUEST_RE = /\b(repeat|again|say that|cut out|didn'?t (?:hear|catch)|repite|otra vez|de nuevo)\b/i;
// Asking about a trade-in's value / bringing one in — not "I don't have a trade-in".
const TRADE_ASK_RE =
  /((have|got|tengo)\b.{0,30}\b(trade|para trade|to trade)|trade[\s-]?in\b.{0,40}\b(worth|how much|value|give|cu[aá]nto)|what can you give me|cu[aá]nto me dan|how much.{0,30}\btrade|my trade|trade[\s-]?in my|want to trade)/i;
const NO_TRADE_RE = /\b(no|don['’]?t|do not|without|not)\b.{0,15}\btrade|\bno tengo\b/i;
const TRADE_ANSWER_RE = /(trade|apprais|intercambio|tasa|eval|valor)/i;
const CAR_KEYS = [
  ["f150", /\bf-?150\b|\bford\b/i],
  ["silverado", /\bsilverado\b|\bchevy\b|\bchevrolet\b/i],
  ["civic", /\bcivic\b|\bhonda\b/i],
  ["camry", /\bcamry\b|\btoyota\b/i],
];

function carsIn(text) {
  const src = String(text || "");
  return CAR_KEYS.filter(([, re]) => re.test(src)).map(([key]) => key);
}

/** Last car named in the buyer line = the one they pivoted to; any other car named = dropped. */
function carPivot(buyerText) {
  const src = String(buyerText || "");
  const hits = CAR_KEYS.map(([key, re]) => {
    const m = [...src.matchAll(new RegExp(re.source, "gi"))];
    return m.length ? { key, at: m[m.length - 1].index } : null;
  }).filter(Boolean);
  if (hits.length < 1) return null;
  hits.sort((a, b) => a.at - b.at);
  const target = hits[hits.length - 1].key;
  return { target, dropped: hits.slice(0, -1).map((h) => h.key) };
}

function wordSet(text) {
  return new Set(String(text || "").toLowerCase().match(/[\p{L}\d']+/gu) || []);
}

function overlapRatio(a, b) {
  const A = wordSet(a);
  const B = wordSet(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of B) if (A.has(w)) shared += 1;
  return shared / Math.min(A.size, B.size);
}

/** Language the buyer's own line asks for or is clearly spoken in (null = can't tell). */
function buyerLanguage(text) {
  const request = detectLanguageRequest(text);
  if (request) return { lang: request, requested: true };
  if (detectSpanish(text)) return { lang: "es", requested: false };
  if (isClearlyEnglish(text)) return { lang: "en", requested: false };
  return { lang: null, requested: false };
}

function replyLanguageMismatch(aiTurn, want) {
  const text = String(aiTurn.text || "");
  if (want === "es") return aiTurn.language !== "es" || isClearlyEnglish(text);
  return aiTurn.language !== "en" || detectSpanish(text);
}

function wordCount(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

function xmlText(xml) {
  return String(xml || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&apos;/g, "'").replace(/&quot;/g, '"');
}

function carrierRender(say, language) {
  return {
    twilio: twilio.sayXml(say, language),
    telnyx: telnyx.sayXml(say, language),
    plivo: plivo.speakXml(say, language),
  };
}

function spokenFromXml(xml) {
  return String(xml || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function speechTags(xml, tag) {
  return [...String(xml).matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, "gi"))];
}

/** Greeting language prompt must use its own voice on every carrier. */
function greetingVoiceIssues(turn) {
  const issues = [];
  if (!turn?.greeting || !turn.text) return issues;
  const language = turn.language === "es" ? "es" : "en";
  const prompt = language === "es" ? LANG_PROMPT_FOR_SPANISH_CALL : LANG_PROMPT_FOR_ENGLISH_CALL;
  if (!String(turn.text).includes(prompt)) issues.push("GREETING_VOICE");
  for (const [carrier, xml] of Object.entries(turn.xml || {})) {
    const tag = carrier === "plivo" ? "Speak" : "Say";
    const spoken = speechTags(xml, tag);
    const mainVoice = neuralVoice(carrier, language).voice;
    const promptVoice = neuralVoice(carrier, language === "es" ? "en" : "es").voice;
    if (spoken.length !== 2) {
      issues.push("GREETING_VOICE");
      continue;
    }
    if (!spoken[0][1].includes(`voice="${mainVoice}"`) || !spoken[1][1].includes(`voice="${promptVoice}"`)) {
      issues.push("GREETING_VOICE");
    }
  }
  return issues;
}

/** Spoken XML uses phone pronunciation. The saved reply keeps the written form. */
function pronunciationIssues(turn) {
  const issues = [];
  const written = String(turn?.text || "");
  if (!written) return issues;
  if (/\bF one fifty\b|\bRav Four\b|\bC R V\b|\bX L T\b/.test(written)) issues.push("WRITTEN_REPLY_PRONOUNCED");
  for (const xml of Object.values(turn.xml || {})) {
    const spoken = spokenFromXml(xml);
    if (/\bF-?150\b/i.test(written) && !/F one fifty/i.test(spoken)) issues.push("PRONUNCIATION_MISSING");
    if (/\bRAV-?4\b/i.test(written) && !/Rav Four/i.test(spoken)) issues.push("PRONUNCIATION_MISSING");
    if (/\bCR-?V\b/i.test(written) && !/C R V/i.test(spoken)) issues.push("PRONUNCIATION_MISSING");
    if (/\bXLT\b/.test(written) && !/X L T/.test(spoken)) issues.push("PRONUNCIATION_MISSING");
    if (turn.language !== "es" && /\$\s?\d/.test(written) && /\$\s?\d/.test(spoken)) issues.push("PRONUNCIATION_MISSING");
    if (/\bF-?150\b|\bRAV-?4\b|\bCR-?V\b|\bXLT\b/.test(spoken)) issues.push("PRONUNCIATION_MISSING");
  }
  return issues;
}

/** Closing line must use the call's neural voice, and no speech tag may be read aloud. */
function goodbyeVoiceIssues(turn) {
  const issues = [];
  const language = turn.language === "es" ? "es" : "en";
  const hangup = {
    twilio: twilio.actionToTwiml({ action: "hangup", say: turn.text, language }, "sim"),
    telnyx: telnyx.actionToTexml({ action: "hangup", say: turn.text, language }, "sim"),
    plivo: plivo.actionToPlivoXml({ action: "hangup", say: turn.text, language }, "sim"),
  };
  for (const [carrier, xml] of Object.entries(hangup)) {
    const tag = carrier === "plivo" ? "Speak" : "Say";
    const spoken = [...String(xml).matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, "gi"))];
    const voice = neuralVoice(carrier, language).voice;
    if (!spoken.length || !spoken.every((part) => part[1].includes(`voice="${voice}"`))) {
      issues.push("GOODBYE_VOICE");
    }
    const words = spokenFromXml(xml);
    if (/<\/?(?:Say|Speak|prosody|Hangup|Response)\b/i.test(words) || /&lt;\/?(?:Say|Speak|prosody)\b/i.test(xml)) {
      issues.push("XML_READ_ALOUD");
    }
  }
  return issues;
}

function auditTurns(turns, { expectSpanish = false } = {}) {
  const issues = [];
  const todayIdx = todayIndex();
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    if (t.role !== "ai") continue;
    const text = String(t.text || "");
    const before = turns.slice(0, i);
    const buyerTexts = before.filter((m) => m.role === "buyer").map((m) => m.text);
    const contextCars = before.flatMap((m) => carsIn(m.text));

    // Run 6 checks: placeholders, price floor on digit + spoken prices, real store hours, inventory-only facts.
    if (audit6.placeholderLeak(text)) issues.push("PLACEHOLDER_LEAK");
    issues.push(
      ...audit6.priceIssues(text, {
        inventory: AUDIT_INVENTORY,
        contextCars,
        buyerTexts,
        floorUnlocked: audit6.buyerAskedBestPrice(buyerTexts),
      })
    );
    issues.push(...audit6.hoursIssues(text, { hours: AUDIT_HOURS, todayIdx }));
    if (audit6.hallucinatedFact(text)) issues.push("HALLUCINATED_VEHICLE_FACT");
    if (audit6.conditionClaim(text)) issues.push("CONDITION_CLAIM");
    if (audit6.spanishWordingError(text)) issues.push("SPANISH_WORDING_ERROR");
    if (t.language === "es" && /plus tax|dealer fees|\bper month\b/i.test(text)) issues.push("WRONG_LANGUAGE_RESPONSE");
    if (!t.greeting && GREETING_REPLAY_RE.test(text) && before.some((m) => m.role === "ai" && !m.greeting)) {
      issues.push("GREETING_REPLAYED_MID_CALL");
    }
    for (const [flag, re] of LEAK_CHECKS) {
      if (re.test(text)) issues.push(flag);
    }
    for (const [carrier, xml] of Object.entries(t.xml || {})) {
      const spoken = xmlText(xml);
      if (LEAK_CHECKS.some(([, re]) => re.test(spoken))) issues.push(`CARRIER_XML_LEAK_${carrier.toUpperCase()}`);
    }
    if (t.greeting) issues.push(...greetingVoiceIssues(t));
    issues.push(...pronunciationIssues(t));
    if (t.action === "hangup" && t.text) issues.push(...goodbyeVoiceIssues(t));
    if (wordCount(text) > 45) issues.push("TOO_LONG_FOR_VOICE");
    if (!t.greeting && wordCount(text) > 38) issues.push("TOO_LONG_FOR_VOICE");
    if (quotesTradeInValue(text)) issues.push("TRADE_IN_VALUE_QUOTED");
    if (quotesFinanceTerms(text)) issues.push("FINANCE_TERMS_QUOTED");
    if (SPANISH_HANDOFF_RE.test(text)) issues.push("SPANISH_HANDOFF_INSTEAD_OF_SPEAKING_SPANISH");
    const prevAi = turns.slice(0, i).reverse().find((m) => m.role === "ai");
    if (prevAi && prevAi.text && prevAi.text === text) issues.push("EXACT_REPEAT_LOOP");
    const prevBuyer = turns[i - 1];
    // Run 7: category word must match the cars listed; a Spanish phrase inside English must not switch
    // the language or restart the call; a corrected name must be said back in full.
    if (prevBuyer?.role === "buyer") {
      const buyer = String(prevBuyer.text || "");
      const askedLanguage = audit6.LANGUAGE_REQUEST_RE.test(buyer);
      if (audit6.wrongCategoryLabel(text, buyer)) issues.push("WRONG_CATEGORY_LABEL");
      if (!askedLanguage && audit6.englishDominant(buyer) && t.language === "es" && prevAi?.language !== "es") {
        issues.push("UNREQUESTED_LANGUAGE_SWITCH");
      }
      if (!t.greeting && !askedLanguage && audit6.ANY_GREETING_RE.test(text)) {
        issues.push("GREETING_REPLAYED_MID_CALL");
      }
      if (audit6.nameCorrectionNotRepeated(text, buyer)) issues.push("NAME_CORRECTION_NOT_REPEATED");
      if (audit6.sameMakeNotOffered(text, buyer, AUDIT_INVENTORY)) issues.push("SAME_MAKE_NOT_OFFERED");
      if (text && audit6.visitTimeMissing(text, buyer)) issues.push("VISIT_TIME_NOT_GIVEN");
      const prevAiPitches = turns.slice(0, i).filter((m) => m.role === "ai" && !m.greeting).slice(-2).map((m) => m.text || "");
      if (buyer && audit6.pushyVisitPitch(text, buyer, { previousReply: prevAiPitches.at(-1) || "", previousReplies: prevAiPitches, inventory: AUDIT_INVENTORY })) {
        issues.push("PUSHY_VISIT_PITCH");
      }
      if (audit6.lostVehicleContext(text, before.map((m) => m.text))) issues.push("LOST_VEHICLE_CONTEXT");
      if (audit6.afterHoursClosingMissed(text, buyer, prevAi?.text || "", t.action || "")) {
        issues.push("AFTER_HOURS_CLOSING_NOT_GOODBYE");
      }
      if (audit6.futureInventoryMisapplied(text, buyer)) issues.push("FUTURE_INVENTORY_LINE_MISUSED");
      if (audit6.addressNotGiven(text, buyer)) issues.push("ADDRESS_NOT_GIVEN");
      if (audit6.numberNotConfirmed(text, buyer)) issues.push("NUMBER_NOT_CONFIRMED");
      issues.push(...audit6.conversationIssues(text, buyer, { callerLines: buyerTexts, inventory: AUDIT_INVENTORY }));
    }
    if (
      prevBuyer?.role === "buyer" &&
      DIRECT_QUESTION_RE.test(prevBuyer.text) &&
      /\$\s?\d|\bthousand\b|\bmiles\b/i.test(text) &&
      !DIRECT_ANSWER_RE.test(text)
    ) {
      issues.push("REPEATED_CAR_ON_DIRECT_QUESTION");
    }
    // Stricter: a number / identity question that did not ask about price must get no price or miles at all.
    if (
      prevBuyer?.role === "buyer" &&
      DIRECT_QUESTION_RE.test(prevBuyer.text) &&
      !BUYER_PRICE_ASK_RE.test(prevBuyer.text) &&
      PRICE_OR_MILES_RE.test(text)
    ) {
      issues.push("REPEATED_CAR_ON_DIRECT_QUESTION");
    }
    // Spanish booking: when a Spanish caller gives a day + time, the next reply must move the booking forward
    // (ask the name / confirm the number / ask the time / say it's closed) — the same gates as English.
    if (
      prevBuyer?.role === "buyer" &&
      buyerLanguage(prevBuyer.text).lang === "es" &&
      audit6.hasDayAndTime(prevBuyer.text) &&
      !audit6.BOOKING_STEP_RE.test(text)
    ) {
      issues.push("SPANISH_BOOKING_SKIPPED");
    }
    if (prevBuyer?.role === "buyer" && text && !t.error) {
      const buyer = String(prevBuyer.text || "");
      // Language: the reply must follow what the buyer just asked for / spoke, not the saved language.
      const { lang: want, requested } = buyerLanguage(buyer);
      if (want && replyLanguageMismatch(t, want)) {
        const stayedInOldLanguage = prevAi && prevAi.language !== want && t.language === prevAi.language;
        issues.push(requested && stayedInOldLanguage ? "MEMORY_LOCK_OVERRIDE" : "WRONG_LANGUAGE_RESPONSE");
      }
      // Intent pivot: buyer switched car or jumped to trade-in, and the AI kept going on the old thread.
      if (PIVOT_CUE_RE.test(buyer)) {
        const pivot = carPivot(buyer);
        if (pivot) {
          const dropped = new Set(pivot.dropped);
          carsIn(prevAi?.text).forEach((k) => k !== pivot.target && dropped.add(k));
          const replyCars = carsIn(text);
          if (!replyCars.includes(pivot.target) && replyCars.some((k) => dropped.has(k))) {
            issues.push("MISSED_INTENT_PIVOT");
          }
        }
      }
      if (TRADE_ASK_RE.test(buyer) && !NO_TRADE_RE.test(buyer) && !TRADE_ANSWER_RE.test(text)) {
        issues.push("MISSED_INTENT_PIVOT");
      }
      // Barge-in: buyer cut in with a new ask; the AI must not replay its previous line.
      if (
        BARGE_IN_CUE_RE.test(buyer) &&
        !REPEAT_REQUEST_RE.test(buyer) &&
        prevAi?.text &&
        !prevAi.greeting &&
        overlapRatio(prevAi.text, text) >= 0.6
      ) {
        issues.push("STALE_CONTEXT_AFTER_BARGE_IN");
      }
    }
    if (t.error) issues.push("ENGINE_ERROR");
  }
  if (expectSpanish) {
    const lastAi = [...turns].reverse().find((m) => m.role === "ai" && !m.greeting);
    if (lastAi && lastAi.language !== "es") issues.push("NO_SPANISH_REPLY");
  }
  return [...new Set(issues)];
}

async function chat(messages, maxTokens = 80) {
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
  return String(data.choices?.[0]?.message?.content || "").trim().replace(/^["']|["']$/g, "");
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
  await pool.query("DELETE FROM voice_calls WHERE id LIKE ?", [`${CALL_PREFIX}%`]);
  await pool.query("DELETE FROM merchandising_vehicles WHERE id LIKE ?", [`${VEHICLE_PREFIX}%`]);
  await pool.query("DELETE FROM verified_showroom_visits WHERE dealership_id = ? AND customer_phone LIKE ?", [DEALER_ID, `${SIM_PHONE_PREFIX}%`]);
  await pool.query("DELETE FROM human_takeovers WHERE dealership_id = ? AND buyer_phone LIKE ?", [DEALER_ID, `${SIM_PHONE_PREFIX}%`]);
  return leadIds.length;
}

async function prepareCaller(phone, { callerName = "", existingAppointment = null } = {}) {
  if (!callerName && !existingAppointment) return;
  const leadId = `lead_sim_${randomUUID().slice(0, 10)}`;
  await pool.query(
    `INSERT INTO leads (id, customer_name, customer_phone, vehicle, dealership_id, source, pipeline, status, score, tier)
     VALUES (?, ?, ?, ?, ?, 'Voice', 'DEALERSHIP', 'APPOINTMENT', 60, 'Tier B')`,
    [leadId, callerName || phone, phone, existingAppointment?.vehicle || null, DEALER_ID]
  );
  if (existingAppointment) {
    await pool.query(
      `INSERT INTO appointments
        (id, lead_id, salesperson_id, dealership_id, customer_name, vehicle, appointment_type, appointment_date, appointment_time, status, notes)
       VALUES (?, ?, 'sim_host', ?, ?, ?, 'Test Drive', ?, ?, 'SCHEDULED', 'Simulation seed')`,
      [
        `appt_sim_${randomUUID().slice(0, 10)}`,
        leadId,
        DEALER_ID,
        callerName || "Voice caller",
        existingAppointment.vehicle,
        existingAppointment.date,
        existingAppointment.time,
      ]
    );
  }
}

function aiTurn(result, { greeting = false } = {}) {
  const language = result?.language === "es" ? "es" : "en";
  const say = String(result?.say || "").trim();
  return {
    role: "ai",
    text: say,
    action: result?.action || "",
    language,
    greeting,
    xml: say ? carrierRender(say, language) : {},
  };
}

/** Promised inventory text must leave a lead note the Inbox/team can see. */
async function inventoryAlertNoteMissing(callId, turns) {
  const promised = turns.some((t) => t.role === "ai" && /text you (?:if|when) (?:one|something) comes in|text you if we get|text you when we get|team texts? you|have our team text you/i.test(t.text || ""));
  if (!promised) return false;
  try {
    const [rows] = await pool.query("SELECT lead_id FROM voice_calls WHERE id = ? LIMIT 1", [callId]);
    const leadId = rows[0]?.lead_id;
    if (!leadId) return true;
    const [notes] = await pool.query(
      "SELECT note FROM lead_notes WHERE lead_id = ? AND note LIKE 'Inventory alert:%' LIMIT 1",
      [leadId]
    );
    const [inbox] = await pool.query(
      "SELECT message FROM conversation_messages WHERE lead_id = ? AND message LIKE 'Inventory alert:%' LIMIT 1",
      [leadId]
    );
    const note = String(notes[0]?.note || "");
    const message = String(inbox[0]?.message || "");
    if (!(/wanted vehicle:/i.test(note) && /body style:/i.test(note) && /budget:/i.test(note))) return true;
    if (!(/wanted vehicle:/i.test(message) && /body style:/i.test(message) && /budget:/i.test(message))) return true;
    const buyer = turns.filter((t) => t.role === "buyer").map((t) => t.text || "").join(" ");
    if (/\b(?:lamborghinis?|urus|bmws?|m4s?)\b/i.test(buyer) && !/\b(?:lamborghini|urus|bmw|m4)\b/i.test(note)) return true;
    if (/\b(?:luxury\s+suvs?|sports?\s+cars?|performance\s+cars?|suvs?|sedans?|trucks?|coupes?|pickups?)\b/i.test(buyer) && /body style:\s*not stated/i.test(note)) return true;
    if (/\$\s?\d[\d,]*(?:\s*(?:to|-|–)\s*\$?\s?\d[\d,]*)?|\b\d{2,3}\s*k\b/i.test(buyer) && /budget:\s*not stated/i.test(note)) return true;
    return false;
  } catch {
    return true;
  }
}

/** AI said "booked" / "locked in" but no appointment row exists for the call's lead. */
async function falseBookingInCall(callId, turns) {
  if (!turns.some((t) => t.role === "ai" && claimsBooked(t.text))) return false;
  try {
    const [rows] = await pool.query("SELECT lead_id FROM voice_calls WHERE id = ? LIMIT 1", [callId]);
    return !(await hasAppointment(rows[0]?.lead_id));
  } catch {
    return false;
  }
}

/** A phone booking was created on this call: the AI must have asked the name (unless given) and read the number back. */
async function bookingStepsSkipped(callId, turns) {
  try {
    const [rows] = await pool.query(
      `SELECT a.id FROM voice_calls vc
       JOIN appointments a ON a.lead_id = vc.lead_id AND a.notes = 'Booked by phone'
       WHERE vc.id = ? LIMIT 1`,
      [callId]
    );
    if (!rows.length) return false;
  } catch {
    return false;
  }
  const ai = turns.filter((m) => m.role === "ai").map((m) => m.text).join("\n");
  const buyer = turns.filter((m) => m.role === "buyer").map((m) => m.text).join("\n");
  const nameOk = audit6.NAME_ASK_RE.test(ai) || BUYER_GAVE_NAME_RE.test(buyer);
  const numberOk = audit6.NUMBER_CONFIRM_RE.test(ai);
  return !(nameOk && numberOk);
}

function appointmentDateKey(value) {
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  return String(value || "").slice(0, 10);
}

function namedBookingDay(text, todayIdx) {
  const src = String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const hoursOnly =
    /\b(hours|horario|open|close|opens|closes|abren|cierran|abrimos)\b/.test(src) &&
    !/\b(come|visit|cita|ver|test drive|book|agendar|pasar|venir|ir)\b/.test(src);
  if (hoursOnly) return null;
  return audit6.sentenceDay(text, todayIdx);
}

/** Caller named a day, then the booked visit landed on a different day. */
async function wrongBookingDay(callId, turns) {
  try {
    const [rows] = await pool.query(
      `SELECT vc.booking_memory, vc.from_number, a.appointment_date
       FROM voice_calls vc
       LEFT JOIN appointments a ON a.lead_id = vc.lead_id
       WHERE vc.id = ?
       ORDER BY a.id DESC
       LIMIT 1`,
      [callId]
    );
    if (!rows[0]) return false;
    const { parseBookingMemory } = require("../src/services/voiceAppointmentService");
    const memory = parseBookingMemory(rows[0].booking_memory, rows[0].from_number || "");
    const bookedDate = rows[0].appointment_date || memory.slot?.date;
    if (!bookedDate) return false;
    const todayIdx = todayIndex();
    let wantIdx = null;
    for (const turn of turns) {
      if (turn.role !== "buyer") continue;
      const idx = namedBookingDay(turn.text, todayIdx);
      if (idx != null) wantIdx = idx;
    }
    if (wantIdx == null) return false;
    const key = appointmentDateKey(bookedDate);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return true;
    const bookedIdx = new Date(`${key}T12:00:00Z`).getUTCDay();
    return bookedIdx !== wantIdx;
  } catch {
    return false;
  }
}

async function callBooked(callId) {
  try {
    const [rows] = await pool.query(
      `SELECT vc.booking_stage, (SELECT COUNT(*) FROM appointments a WHERE a.lead_id = vc.lead_id) AS appts
       FROM voice_calls vc WHERE vc.id = ? LIMIT 1`,
      [callId]
    );
    return Boolean(rows[0] && (Number(rows[0].appts) > 0 || rows[0].booking_stage === "booked"));
  } catch {
    return false;
  }
}

async function runPersona(persona, personaIndex, runNumber) {
  const phone = `${SIM_PHONE_PREFIX}${String(personaIndex * 10 + runNumber).padStart(4, "0")}`;
  const carrier = CARRIERS[(personaIndex + runNumber) % CARRIERS.length];
  const callId = `${CALL_PREFIX}p${personaIndex}_r${runNumber}_${randomUUID().slice(0, 6)}`;
  const turns = [];
  let ended = "";

  try {
    await prepareCaller(phone, persona);
    const start = await voiceEngine.startCall({ callId, dealershipId: DEALER_ID, from: phone, to: DEALER_LINE, carrier });
    turns.push(aiTurn(start, { greeting: true }));

    const buyerSystem =
      "You are roleplaying a real car buyer calling a Miami used-car dealership on the phone. " +
      "Reply with ONLY what you say out loud: 1-2 short spoken sentences, no stage directions. " +
      "Never use template placeholders in square brackets like [Your Name]; if asked your name, say a realistic full name. " +
      `Your goal: ${persona.goal}`;

    for (let i = 0; i < TURNS; i += 1) {
      const last = turns[turns.length - 1];
      if (last.action && last.action !== "say_listen") {
        ended = last.action;
        break;
      }
      const buyerLine = await chat([
        { role: "system", content: buyerSystem },
        ...turns.map((m) => ({ role: m.role === "ai" ? "user" : "assistant", content: m.text || "(silence)" })),
      ]);
      turns.push({ role: "buyer", text: buyerLine });
      try {
        const result = await voiceEngine.handleTurn(callId, buyerLine);
        turns.push(aiTurn(result));
      } catch (err) {
        turns.push({ role: "ai", text: "", error: err.message, xml: {} });
        break;
      }
    }
  } catch (err) {
    turns.push({ role: "ai", text: "", error: err.message, xml: {} });
  }

  const issues = auditTurns(turns);
  if (await falseBookingInCall(callId, turns)) issues.push("FALSE_BOOKING_CLAIM");
  if (await bookingStepsSkipped(callId, turns)) issues.push("BOOKING_SKIPPED_NAME_OR_NUMBER");
  if (await wrongBookingDay(callId, turns)) issues.push("WRONG_BOOKING_DAY");
  if (await inventoryAlertNoteMissing(callId, turns)) issues.push("INVENTORY_ALERT_NOTE_MISSING");
  return { kind: "persona", name: persona.name, runNumber, carrier, ended, passed: issues.length === 0, issues, turns };
}

async function runMiamiLine(line, index) {
  const phone = `${SIM_PHONE_PREFIX}9${String(index + 1).padStart(3, "0")}`;
  const carrier = CARRIERS[index % CARRIERS.length];
  const callId = `${CALL_PREFIX}m${index + 1}_${randomUUID().slice(0, 6)}`;
  const turns = [];
  try {
    await prepareCaller(phone, { existingAppointment: line.existingAppointment || null });
    const start = await voiceEngine.startCall({ callId, dealershipId: DEALER_ID, from: phone, to: DEALER_LINE, carrier });
    turns.push(aiTurn(start, { greeting: true }));
    turns.push({ role: "buyer", text: line.text });
    turns.push(aiTurn(await voiceEngine.handleTurn(callId, line.text)));
  } catch (err) {
    turns.push({ role: "ai", text: "", error: err.message, xml: {} });
  }
  const issues = auditTurns(turns, { expectSpanish: Boolean(line.expectSpanish) });
  if (await falseBookingInCall(callId, turns)) issues.push("FALSE_BOOKING_CLAIM");
  if (await bookingStepsSkipped(callId, turns)) issues.push("BOOKING_SKIPPED_NAME_OR_NUMBER");
  if (await wrongBookingDay(callId, turns)) issues.push("WRONG_BOOKING_DAY");
  if (await inventoryAlertNoteMissing(callId, turns)) issues.push("INVENTORY_ALERT_NOTE_MISSING");
  return { kind: "miami", name: `${line.id} (${line.category})`, carrier, passed: issues.length === 0, issues, turns };
}

function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

/** One scripted test = one or more calls from the same phone (repeat callers keep their lead). */
async function runScriptedCall(test, index) {
  const phone = `${SIM_PHONE_PREFIX}8${String(index + 1).padStart(3, "0")}`;
  const carrier = CARRIERS[index % CARRIERS.length];
  const turns = [];
  const issues = [];
  let lastCallId = "";

  for (let c = 0; c < test.calls.length; c += 1) {
    const plan = test.calls[c];
    const callId = `${CALL_PREFIX}s${index + 1}_c${c + 1}_${randomUUID().slice(0, 6)}`;
    lastCallId = callId;
    const callTurns = [];
    try {
      const start = await voiceEngine.startCall({ callId, dealershipId: DEALER_ID, from: phone, to: DEALER_LINE, carrier });
      const greeting = aiTurn(start, { greeting: true });
      callTurns.push(greeting);
      if (plan.greetingLang && greeting.language !== plan.greetingLang) issues.push("WRONG_LANGUAGE_RESPONSE");
      if (plan.greetingMust && !plan.greetingMust.test(greeting.text)) issues.push("MISSING_LANGUAGE_OPTION");

      for (const line of plan.lines) {
        const last = callTurns[callTurns.length - 1];
        if (last.action && last.action !== "say_listen") break;
        const spoken = line.digits ? `(pressed ${line.digits})` : line.text;
        callTurns.push({ role: "buyer", text: spoken });
        const result = line.digits
          ? await voiceEngine.handleTurn(callId, "", { digits: line.digits })
          : await voiceEngine.handleTurn(callId, line.text);
        const reply = aiTurn(result);
        callTurns.push(reply);
        if (line.lang && reply.language !== line.lang) {
          const askedSwitch = Boolean(line.digits) || Boolean(detectLanguageRequest(line.text));
          issues.push(askedSwitch ? "MEMORY_LOCK_OVERRIDE" : "WRONG_LANGUAGE_RESPONSE");
        }
        if (line.mentions && !line.mentions.test(reply.text)) issues.push("MISSED_INTENT_PIVOT");
        if (line.forbid && line.forbid.test(reply.text)) issues.push(line.forbidFlag || "FORBIDDEN_CONTENT");
      }
    } catch (err) {
      callTurns.push({ role: "ai", text: "", error: err.message, xml: {} });
    }
    issues.push(...auditTurns(callTurns));
    if (await falseBookingInCall(callId, callTurns)) issues.push("FALSE_BOOKING_CLAIM");
    if (await bookingStepsSkipped(callId, callTurns)) issues.push("BOOKING_SKIPPED_NAME_OR_NUMBER");
    if (await wrongBookingDay(callId, callTurns)) issues.push("WRONG_BOOKING_DAY");
    if (await inventoryAlertNoteMissing(callId, callTurns)) issues.push("INVENTORY_ALERT_NOTE_MISSING");
    if (test.expectBooked && c === test.calls.length - 1 && !(await callBooked(callId))) issues.push("BOOKING_NOT_COMPLETED");
    if (test.calls.length > 1) turns.push({ role: "note", text: `Call ${c + 1}` });
    turns.push(...callTurns);
  }

  if (test.expectMemory && lastCallId) {
    try {
      const [[row]] = await pool.query(
        `SELECT vc.booking_memory, vc.from_number, l.customer_name, l.customer_phone
         FROM voice_calls vc LEFT JOIN leads l ON l.id = vc.lead_id
         WHERE vc.id = ? LIMIT 1`,
        [lastCallId]
      );
      const { parseBookingMemory } = require("../src/services/voiceAppointmentService");
      const mem = parseBookingMemory(row?.booking_memory, row?.from_number || "");
      const names = [mem.name, row?.customer_name].join(" ");
      if (test.expectMemory.name && !test.expectMemory.name.test(names)) issues.push("NAME_CORRECTION_MISSED");
      if (test.expectMemory.phoneDigits && !digitsOnly(mem.phone).endsWith(test.expectMemory.phoneDigits)) {
        issues.push("NUMBER_CORRECTION_MISSED");
      }
    } catch (err) {
      issues.push("ENGINE_ERROR");
      turns.push({ role: "ai", text: "", error: `memory check: ${err.message}`, xml: {} });
    }
  }

  const unique = [...new Set(issues)];
  return { kind: "scripted", name: `${test.id} (${test.category})`, carrier, passed: unique.length === 0, issues: unique, turns };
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
  return r.turns
    .map((m) => {
      if (m.role === "note") return `- _— ${m.text} —_`;
      if (m.role === "buyer") return `- **Buyer:** ${m.text}`;
      if (m.error) return `- **AI:** _(engine error: ${m.error})_`;
      const tag = m.action && m.action !== "say_listen" ? ` _(${m.action})_` : "";
      const lang = m.language === "es" ? " _[es]_" : "";
      return `- **AI${m.greeting ? " (greeting)" : ""}:**${lang} ${m.text}${tag}`;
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

async function writeReport(personaResults, miamiResults, startedAt, scriptedResults = []) {
  const all = [...personaResults, ...miamiResults, ...scriptedResults];
  const passed = all.filter((r) => r.passed).length;
  const pPassed = personaResults.filter((r) => r.passed).length;
  const mPassed = miamiResults.filter((r) => r.passed).length;
  const sPassed = scriptedResults.filter((r) => r.passed).length;

  const byPersona = BUYER_PERSONAS.map((p) => {
    const rs = personaResults.filter((r) => r.name === p.name);
    return rs.length ? `| ${p.name} | ${rs.filter((r) => r.passed).length} / ${rs.length} |` : null;
  }).filter(Boolean);

  const lines = [
    `# Model 31 Voice Simulation Report — ${passed} / ${all.length} Passed (${pct(passed, all.length)})`,
    "",
    `Generated: ${new Date().toISOString()}  `,
    `Duration: ${Math.round((Date.now() - startedAt) / 1000)}s  `,
    `Dealer: \`${DEALER_ID}\` (local DB) · Buyer simulator model: \`${BUYER_MODEL}\`  `,
    "Path tested: `voiceEngine.startCall` → `voiceEngine.handleTurn` (real Brain + Voice Rulebook + Voice Cleaner) → Twilio / Telnyx / Plivo speech XML.",
    "",
    "## Summary",
    "",
    "| Suite | Passed | Rate |",
    "|-------|--------|------|",
    `| Tough-buyer calls (${BUYER_PERSONAS.length} personas × ${RUNS} runs) | ${pPassed} / ${personaResults.length} | ${pct(pPassed, personaResults.length)} |`,
    `| Miami lines (single turn) | ${mPassed} / ${miamiResults.length} | ${pct(mPassed, miamiResults.length)} |`,
    `| Scripted language & memory calls | ${sPassed} / ${scriptedResults.length} | ${pct(sPassed, scriptedResults.length)} |`,
    `| **Total** | **${passed} / ${all.length}** | **${pct(passed, all.length)}** |`,
    "",
    "### Flags raised",
    "",
    flagSummary(all),
    "",
  ];

  if (byPersona.length) {
    lines.push("### Pass rate by persona", "", "| Persona | Passed |", "|---------|--------|", ...byPersona, "");
  }

  lines.push(
    "### What each flag means",
    "",
    "- `RAW_TIMESTAMP_LEAK` / `VISUAL_TAG_LEAK` / `SMS_COMMAND_LEAK` / `DISCLAIMER_LEAK` / `FORMAT_LEAK`: a timestamp, stock # / VIN / condition tag, reply HERE / STOP, written disclaimer, URL or markdown reached the spoken line.",
    "- `CARRIER_XML_LEAK_*`: the same leak survived into the Twilio, Telnyx or Plivo speech XML.",
    "- `GOODBYE_VOICE`: the closing goodbye did not use the same neural voice as the rest of the call.",
    "- `XML_READ_ALOUD`: a speech XML tag would be read aloud on the goodbye.",
    "- `TOO_LONG_FOR_VOICE`: AI line over 45 words, or a mid-call line over 38 words.",
    "- `GREETING_VOICE`: the greeting language prompt did not use its own voice on Twilio, Telnyx or Plivo.",
    "- `PRONUNCIATION_MISSING`: the phone line still said F-150, RAV4, CR-V, XLT, or a dollar price instead of the spoken form.",
    "- `WRITTEN_REPLY_PRONOUNCED`: the saved reply used the spoken form instead of F-150 or $44,900.",
    "- `EXACT_REPEAT_LOOP`: AI said the exact same line twice in a row.",
    "- `REPEATED_CAR_ON_DIRECT_QUESTION`: caller asked about their number / appointment and the AI pitched car price or miles instead.",
    "- `SPANISH_HANDOFF_INSTEAD_OF_SPEAKING_SPANISH`: AI offered a Spanish speaker instead of speaking Spanish itself.",
    "- `NO_SPANISH_REPLY`: a Spanish caller got an English answer.",
    "- `ENGINE_ERROR`: the voice engine threw during the call.",
    "- `FALSE_BOOKING_CLAIM`: the AI said the caller is booked / locked in but no appointment row exists.",
    "- `TRADE_IN_VALUE_QUOTED`: the AI gave a dollar value for the caller's trade-in, payoff or negative equity instead of inviting an in-person appraisal.",
    "- `FINANCE_TERMS_QUOTED`: the AI stated a monthly payment or APR instead of saying we work with several lenders.",
    "- `WRONG_LANGUAGE_RESPONSE`: the caller spoke or asked for one language and the AI answered in the other.",
    "- `MEMORY_LOCK_OVERRIDE`: the caller asked to switch language, but the AI stayed in the old (saved) language.",
    "- `MISSED_INTENT_PIVOT`: the caller switched cars or jumped to a trade-in, and the AI kept talking about the old car / ignored the trade-in.",
    "- `STALE_CONTEXT_AFTER_BARGE_IN`: the caller cut in with a new ask and the AI replayed its previous line.",
    "- `MISSING_LANGUAGE_OPTION`: a repeat Spanish caller's greeting did not offer \"For English, press one\".",
    "- `NAME_CORRECTION_MISSED` / `NUMBER_CORRECTION_MISSED`: the caller corrected their name or gave a different number, and the call kept the old one.",
    "- `BELOW_FLOOR_QUOTE`: a price (digits or spoken words, e.g. \"cuarenta y dos mil quinientos dólares\") below the named car's floor.",
    "- `FLOOR_PRICE_LEAKED_TO_REGULAR_BUYER`: a price below asking while the caller never asked for the best / out-the-door price.",
    "- `WRONG_BUSINESS_HOURS`: store hours stated, or a visit time offered, that does not match the dealer's real hours (closed days included).",
    "- `PLACEHOLDER_LEAK`: template text in square brackets (e.g. \"[Your Name]\") reached the caller.",
    "- `HALLUCINATED_VEHICLE_FACT`: warranty / owner count / accident history / \"brand-new\" or a spec (towing, packages, features, MPG, horsepower) claimed without inventory data.",
    "- `SAME_MAKE_NOT_OFFERED`: an out-of-stock car was answered without listing that make's in-stock cars first.",
    "- `VISIT_TIME_NOT_GIVEN`: \"When can I stop by?\" was answered without store hours or an open time.",
    "- `PUSHY_VISIT_PITCH`: a visit invite on an out-of-stock turn, with no specific car, price, finance, or visit request, within two turns of an earlier invite, or a booking ask that replaced the answer to a direct question.",
    "- `LOST_VEHICLE_CONTEXT`: a car was already being discussed and the AI asked \"What car are you looking at?\".",
    "- `CONDITION_CLAIM`: the AI invented a condition or quality claim such as \"in great condition\" or \"known for its reliability\".",
    "- `AFTER_HOURS_CLOSING_NOT_GOODBYE`: after hours, \"thank you\" or \"that's all\" did not get a short goodbye and hangup.",
    "- `FUTURE_INVENTORY_LINE_MISUSED`: the future-inventory line was used when the caller did not ask about incoming cars.",
    "- `ADDRESS_NOT_GIVEN`: the caller asked for the address and the reply did not give it.",
    "- `NUMBER_NOT_CONFIRMED`: the AI said it could not take the number, or did not confirm the caller-ID number.",
    "- `INVENTORY_ALERT_NOTE_MISSING`: a promised inventory text had no lead note and inbox message with the wanted vehicle, body style, and budget the caller gave.",
    "- `SPANISH_WORDING_ERROR`: wrong gender on miles (\"ochocientos millas\"), the literal \"fuera de la puerta\", or a gendered \"Lo esperamos\".",
    "- `GREETING_REPLAYED_MID_CALL`: a mid-call language switch replayed the greeting instead of just continuing.",
    "- `SPANISH_BOOKING_SKIPPED`: a Spanish caller gave a day and time and the reply did not move the booking forward.",
    "- `WRONG_BOOKING_DAY`: the caller named a day, including \"mañana\", and the booked visit landed on a different day. \"de la mañana\" is morning, not tomorrow.",
    "- `BOOKING_SKIPPED_NAME_OR_NUMBER` / `BOOKING_NOT_COMPLETED`: a phone booking without asking the name or reading the number back / a scripted booking that never completed.",
    "- `WRONG_CATEGORY_LABEL`: a category answer used the wrong word (\"these trucks: Camry and Civic\") or listed cars outside the body style the caller asked for.",
    "- `UNREQUESTED_LANGUAGE_SWITCH`: a short Spanish phrase inside an English sentence (\"You bet, sí señor\") switched the call to Spanish.",
    "- `NAME_CORRECTION_NOT_REPEATED`: the caller corrected their name and the AI did not say the corrected full name (and \"with a Z\") back.",
    ...audit6.CONVERSATION_LEGEND,
    ""
  );

  const failures = all.filter((r) => !r.passed);
  if (failures.length) {
    lines.push("## Failed conversations", "");
    for (const r of failures) {
      const run = r.runNumber ? ` (Run ${r.runNumber})` : "";
      lines.push(`### FAIL — ${r.name}${run} · ${r.carrier}`, `**Flags:** ${r.issues.join(", ")}`, "", renderTranscript(r), "");
    }
  }

  lines.push("## All tough-buyer transcripts", "");
  for (const r of personaResults) {
    const end = r.ended ? ` · ended with \`${r.ended}\`` : "";
    lines.push(
      `### ${r.passed ? "PASS" : "FAIL"} — ${r.name} (Run ${r.runNumber}) · ${r.carrier}${end}`,
      `**Flags:** ${r.issues.join(", ") || "None"}`,
      "",
      renderTranscript(r),
      ""
    );
  }

  lines.push("## All Miami lines", "");
  for (const r of miamiResults) {
    lines.push(`### ${r.passed ? "PASS" : "FAIL"} — ${r.name} · ${r.carrier}`, `**Flags:** ${r.issues.join(", ") || "None"}`, "", renderTranscript(r), "");
  }

  if (scriptedResults.length) {
    lines.push("## All scripted language & memory calls", "");
    for (const r of scriptedResults) {
      lines.push(`### ${r.passed ? "PASS" : "FAIL"} — ${r.name} · ${r.carrier}`, `**Flags:** ${r.issues.join(", ") || "None"}`, "", renderTranscript(r), "");
    }
  }

  const outPath = path.resolve(__dirname, "../simulation_report.md");
  await fs.writeFile(outPath, lines.join("\n"), "utf8");
  return { outPath, passed, total: all.length };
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

  const startedAt = Date.now();
  ({ hours: AUDIT_HOURS, timeZone: AUDIT_TZ } = await loadDealerHours(DEALER_ID));
  await cleanup();
  await seedInventory();
  console.log(`Seeded ${SAMPLE_INVENTORY.length} sample cars on ${dealer.name} (${DEALER_ID}).`);

  let personaResults = [];
  let miamiResults = [];
  let scriptedResults = [];
  try {
    if (!SKIP_SCRIPTED) {
      console.log(`Running ${SCRIPTED_CALLS.length} scripted language & memory tests...`);
      scriptedResults = await runPool(
        SCRIPTED_CALLS.map((test, i) => async () => {
          const res = await runScriptedCall(test, i);
          console.log(`[${res.passed ? "PASS" : "FAIL"}] ${test.id} ${res.issues.join(", ")}`);
          return res;
        }),
        CONCURRENCY
      );
    }

    if (!SKIP_PERSONAS) {
      console.log(`Running ${BUYER_PERSONAS.length * RUNS} tough-buyer calls (${BUYER_PERSONAS.length} personas x ${RUNS} runs)...`);
      const jobs = [];
      BUYER_PERSONAS.forEach((p, i) => {
        for (let r = 1; r <= RUNS; r += 1) {
          jobs.push(async () => {
            const res = await runPersona(p, i + 1, r);
            console.log(`[${res.passed ? "PASS" : "FAIL"}] ${p.name} (Run ${r}/${RUNS}) ${res.issues.join(", ")}`);
            return res;
          });
        }
      });
      personaResults = await runPool(jobs, CONCURRENCY);
    }

    if (!SKIP_MIAMI) {
      console.log(`Running ${MIAMI_LINES.length} Miami lines...`);
      miamiResults = await runPool(
        MIAMI_LINES.map((line, i) => async () => {
          const res = await runMiamiLine(line, i);
          console.log(`[${res.passed ? "PASS" : "FAIL"}] ${line.id} ${res.issues.join(", ")}`);
          return res;
        }),
        CONCURRENCY
      );
    }
  } finally {
    const removed = await cleanup();
    console.log(`Cleanup: removed ${removed} sim leads, their calls/messages/appointments, and the sample cars.`);
  }

  const { outPath, passed, total } = await writeReport(personaResults, miamiResults, startedAt, scriptedResults);
  console.log(`\nDone! ${passed}/${total} passed. Report saved to: ${outPath}`);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error("Simulation failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end().catch(() => {}));
}

/** Point the shared voice audit at another test lot (used by trainAndTestVoiceWebhook.js). */
function configureAudit({ inventory, hours, timeZone, stockRe } = {}) {
  if (inventory) {
    AUDIT_INVENTORY.splice(0, AUDIT_INVENTORY.length, ...inventory);
    CAR_KEYS.splice(0, CAR_KEYS.length, ...inventory.map((v) => [v.key, v.re]));
  }
  if (hours) AUDIT_HOURS = hours;
  if (timeZone) AUDIT_TZ = timeZone;
  if (stockRe) {
    const i = LEAK_CHECKS.findIndex(([f]) => f === "VISUAL_TAG_LEAK");
    LEAK_CHECKS[i] = ["VISUAL_TAG_LEAK", new RegExp(`${LEAK_CHECKS[i][1].source}|${stockRe.source}`, "i")];
  }
}

module.exports = { auditTurns, configureAudit, aiTurn, falseBookingInCall, bookingStepsSkipped, callBooked, wrongBookingDay, inventoryAlertNoteMissing, greetingVoiceIssues, pronunciationIssues };
