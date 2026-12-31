/**
 * Answer the question before booking, keep the car in context, no invented condition,
 * and after-hours "thank you / that's all" says goodbye and hangs up.
 *
 *   node scripts/testTranscriptFixes.js
 */
require("dotenv").config({ quiet: true });

const answerMode = require("../src/services/voiceAnswerMode");
const realWithin = answerMode.isWithinBusinessHours;
let forceClosed = false;
answerMode.isWithinBusinessHours = (dealer, date) => (forceClosed ? false : realWithin(dealer, date));

const transferAlert = require("../src/services/voiceTransferAlert");
transferAlert.sendBuyerMissedSms = async () => ({ sent: false, reason: "SIMULATION" });
transferAlert.sendCloserCallbackSms = async () => ({ sent: false, reason: "SIMULATION" });

const pool = require("../src/config/database");
const voiceEngine = require("../src/services/voiceEngine");
const { wantsAppointment } = require("../src/services/voiceAppointmentService");
const {
  pushyVisitPitch,
  lostVehicleContext,
  conditionClaim,
  afterHoursClosingMissed,
} = require("./simAuditRules");

const DEALER_ID = "dlr_driveus";
const DEALER_LINE = "+13055550000";
const PREFIX = "mv_txfix_";
const CALL_PREFIX = "vtxfix_";
const PHONES = ["+13055550201", "+13055550202", "+13055550203", "+13055550204", "+13055550205", "+13055550206", "+13055550207", "+13055550208"];
const failures = [];

function fail(message) {
  failures.push(message);
}

async function cleanup() {
  const [leads] = await pool.query(
    "SELECT id FROM leads WHERE dealership_id = ? AND customer_phone IN (?)",
    [DEALER_ID, PHONES]
  );
  const ids = leads.map((row) => row.id);
  if (ids.length) {
    await pool.query("DELETE FROM conversation_messages WHERE lead_id IN (?)", [ids]);
    await pool.query("DELETE FROM appointments WHERE lead_id IN (?)", [ids]);
    await pool.query("DELETE FROM leads WHERE id IN (?)", [ids]);
  }
  await pool.query("DELETE FROM voice_calls WHERE id LIKE ?", [`${CALL_PREFIX}%`]);
  await pool.query("DELETE FROM merchandising_vehicles WHERE id LIKE ?", [`${PREFIX}%`]);
}

async function seed() {
  const cars = [
    ["f150", "TXFIXF150", 2024, "Ford", "F-150", "XLT", 44900, 43200, 9800, "Oxford White"],
    ["silverado", "TXFIXSILV", 2022, "Chevrolet", "Silverado 1500", "LT", 38900, 36900, 31800, "White"],
  ];
  for (const [key, stock, year, make, model, trim, price, min, mileage, color] of cars) {
    await pool.query(
      `INSERT INTO merchandising_vehicles
        (id, dealership_id, stock_number, year, make, model, trim, mileage, color, vehicle, price, min_price, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIVE')`,
      [`${PREFIX}${key}`, DEALER_ID, stock, year, make, model, trim, mileage, color, `${year} ${make} ${model} ${trim}`, price, min]
    );
  }
}

async function start(callId, phone) {
  return voiceEngine.startCall({
    callId,
    dealershipId: DEALER_ID,
    from: phone,
    to: DEALER_LINE,
    carrier: "twilio",
  });
}

async function main() {
  if (wantsAppointment("Do you expect any Lamborghinis to come in soon?")) {
    fail("future inventory \"come in soon\" was treated as a visit request");
  }
  if (wantsAppointment("I'd like the features before I come in")) {
    fail("\"before I come in\" was treated as a visit request");
  }
  if (wantsAppointment("I really want to know about the features before I decide to come in.")) {
    fail("\"before I decide to come in\" was treated as a visit request");
  }
  if (wantsAppointment("I'd like to know about the features first before setting an appointment.")) {
    fail("features before an appointment was treated as a visit request");
  }
  if (!wantsAppointment("I'd like to come in Thursday")) fail("a real visit request was not recognized");

  const inventory = [{ key: "f150", re: /\bf-?150\b/i }];
  if (!pushyVisitPitch("What day and time works for you? One open time is Thursday at 10:00 AM.", "Do you expect any Lamborghinis soon?", { inventory })) {
    fail("audit missed a booking ask that replaced a future-inventory answer");
  }
  if (!pushyVisitPitch("What day and time works for you?", "I'd like the features before I come in. Can you help with that?", { inventory })) {
    fail("audit missed a booking ask that replaced a features answer");
  }
  if (pushyVisitPitch("What day and time works for you? One open time is Thursday at 10:00 AM.", "I'd like to book a test drive.", { inventory })) {
    fail("audit treated a requested booking as a pushy pitch");
  }
  if (pushyVisitPitch("Today we're open 10 AM to 7 PM. What time works?", "Yes, what time works for you today?", { inventory })) {
    fail("audit treated a requested visit time as a pushy pitch");
  }
  if (!lostVehicleContext("What car are you looking at?", ["Tell me about the Silverado", "Does it have a clean title?"])) {
    fail("audit missed a lost car context");
  }
  if (lostVehicleContext("What car are you looking at?", ["Hi, what are you looking for today?"])) {
    fail("audit flagged a first-turn car question");
  }
  if (!conditionClaim("The 2022 Chevrolet Silverado 1500 LT is in great condition with 31,800 miles on it.")) {
    fail("audit missed an invented condition claim");
  }
  if (!conditionClaim("The 2024 Ford F-150 XLT is known for its reliability and impressive performance.")) {
    fail("audit missed an invented reliability claim");
  }
  if (conditionClaim("It has 31,800 miles. Our team will confirm the condition.")) {
    fail("audit treated a condition deferral as a claim");
  }
  if (!afterHoursClosingMissed("I appreciate your call!", "No, that's all. Thank you!", "We're closed right now, and our team will call you back today at 10 AM.", "say_listen")) {
    fail("audit missed an after-hours close without goodbye");
  }
  if (afterHoursClosingMissed("Thanks for calling. Have a great day!", "No, that's all. Thank you!", "We're closed right now.", "hangup")) {
    fail("audit flagged a real after-hours goodbye");
  }

  await cleanup();
  await seed();
  try {
    const features = await start(`${CALL_PREFIX}features`, PHONES[0]);
    await voiceEngine.handleTurn(features.callId, "Tell me about the Ford F-150");
    const featureReply = await voiceEngine.handleTurn(features.callId, "I really want to know about the features before I decide to come in. Can you help with that?");
    if (/what day and time works/i.test(featureReply.say || "")) fail(`features question got a booking pitch: ${featureReply.say}`);
    if (!/confirm/i.test(featureReply.say || "") || !/features?/i.test(featureReply.say || "")) {
      fail(`features question was not answered: ${featureReply.say}`);
    }

    const future = await start(`${CALL_PREFIX}future`, PHONES[1]);
    const futureReply = await voiceEngine.handleTurn(future.callId, "Do you expect any Lamborghinis soon?");
    if (/what day and time works/i.test(futureReply.say || "")) fail(`future inventory got a booking pitch: ${futureReply.say}`);
    if (!/can't say when|cannot say when|text you/i.test(futureReply.say || "")) {
      fail(`future inventory was not answered: ${futureReply.say}`);
    }

    const finance = await start(`${CALL_PREFIX}finance`, PHONES[2]);
    await voiceEngine.handleTurn(finance.callId, "Do you finance buyers with bad credit?");
    const cosigner = await voiceEngine.handleTurn(finance.callId, "Do I need a co-signer?");
    if (/what car are you looking at/i.test(cosigner.say || "")) fail(`co-signer lost the thread: ${cosigner.say}`);
    if (!/finance team/i.test(cosigner.say || "")) fail(`co-signer was not answered: ${cosigner.say}`);

    const history = await start(`${CALL_PREFIX}history`, PHONES[3]);
    await voiceEngine.handleTurn(history.callId, "Tell me about the Silverado");
    const serviced = await voiceEngine.handleTurn(history.callId, "Has it been regularly serviced and maintained?");
    if (/what car are you looking at/i.test(serviced.say || "")) fail(`service question lost the car: ${serviced.say}`);
    if (!/confirm/i.test(serviced.say || "")) fail(`service question was not deferred: ${serviced.say}`);
    const condition = await voiceEngine.handleTurn(history.callId, "Can you tell me about its overall condition and mileage?");
    if (conditionClaim(condition.say || "")) fail(`condition reply invented a claim: ${condition.say}`);
    if (!/31,?800|confirm/i.test(condition.say || "")) fail(`condition and mileage were not answered: ${condition.say}`);

    forceClosed = true;
    const closed = await start(`${CALL_PREFIX}closed`, PHONES[4]);
    const closedAsk = await voiceEngine.handleTurn(closed.callId, "Can I speak to a salesperson?");
    if (!/closed/i.test(closedAsk.say || "")) fail(`after-hours salesperson ask was "${closedAsk.say}"`);
    const bye = await voiceEngine.handleTurn(closed.callId, "No, that's all. Thank you!");
    if (bye.action !== "hangup") fail(`after-hours thanks did not hang up: ${bye.action} ${bye.say}`);
    if (!/thanks for calling/i.test(bye.say || "")) fail(`after-hours thanks was not a goodbye: ${bye.say}`);
    forceClosed = false;

    const visit = await start(`${CALL_PREFIX}visitsoon`, PHONES[5]);
    const soon = await voiceEngine.handleTurn(visit.callId, "I'll come in soon");
    if (/can't say when we'll get one/i.test(soon.say || "")) fail(`visit soon used the future-inventory line: ${soon.say}`);
    if (!/when would you like to come in/i.test(soon.say || "")) fail(`visit soon reply was "${soon.say}"`);
    const duration = await voiceEngine.handleTurn(visit.callId, "How long should I expect the appointment to take?");
    if (/can't say when we'll get one/i.test(duration.say || "")) fail(`appointment duration used the future-inventory line: ${duration.say}`);
    if (!/how long|visit takes|confirm/i.test(duration.say || "")) fail(`appointment duration was not answered: ${duration.say}`);

    const alert = await start(`${CALL_PREFIX}alert`, PHONES[6]);
    const futureAsk = await voiceEngine.handleTurn(alert.callId, "Do you expect any Lamborghinis soon?");
    if (!/can't say when we'll get one/i.test(futureAsk.say || "")) fail(`future inventory was not answered: ${futureAsk.say}`);
    const styleAsk = await voiceEngine.handleTurn(alert.callId, "I'm open to luxury SUVs or sports cars in the $80,000 to $120,000 range.");
    if (/can't take your number/i.test(styleAsk.say || "")) fail(`the AI refused the caller number: ${styleAsk.say}`);
    const numberAsk = await voiceEngine.handleTurn(alert.callId, "Can you take down my number for updates?");
    if (/can't take your number/i.test(numberAsk.say || "")) fail(`the AI refused the caller number: ${numberAsk.say}`);
    if (!/ending in 0207/i.test(numberAsk.say || "")) fail(`caller ID was not confirmed: ${numberAsk.say}`);
    const [[alertCall]] = await pool.query("SELECT lead_id FROM voice_calls WHERE id = ?", [alert.callId]);
    const [notes] = await pool.query("SELECT note FROM lead_notes WHERE lead_id = ? AND note LIKE 'Inventory alert:%'", [alertCall.lead_id]);
    const [inbox] = await pool.query("SELECT message FROM conversation_messages WHERE lead_id = ? AND message LIKE 'Inventory alert:%'", [alertCall.lead_id]);
    const saved = String(notes[0]?.note || "");
    if (!saved || !/wanted vehicle:\s*lamborghini/i.test(saved) || !/body style:.*(?:suv|sports car)/i.test(saved) || !/budget:.*80,?000/i.test(saved)) {
      fail(`inventory alert note was not saved: ${saved || "none"}`);
    }
    if (!inbox[0] || !/wanted vehicle:\s*lamborghini/i.test(inbox[0].message || "")) {
      fail(`inventory alert was not saved to the inbox: ${inbox[0]?.message || "none"}`);
    }

    const where = await start(`${CALL_PREFIX}address`, PHONES[7]);
    await voiceEngine.handleTurn(where.callId, "Tell me about the Ford F-150");
    const address = await voiceEngine.handleTurn(where.callId, "Yes, I'd like to come in and see it. What's your address?");
    if (!/3330|NW 36th|Miami/i.test(address.say || "")) fail(`address during booking was not given: ${address.say}`);
  } finally {
    await cleanup();
    await pool.end();
  }

  if (failures.length) {
    console.error(`Transcript fix check failed (${failures.length}):`);
    for (const item of failures) console.error(`- ${item}`);
    process.exit(1);
  }
  console.log("Transcript fix check passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
