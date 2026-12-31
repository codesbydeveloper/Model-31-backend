/**
 * 31-day learner ranking and skip rules.
 * Does not call OpenAI, send texts, or place phone calls.
 *
 *   node scripts/testVoice31DayLearner.js
 */
require("dotenv").config();
const pool = require("../src/config/database");
const {
  isWholeMessageOptOut,
  isAngryBuyerText,
  callIsBadForLearning,
  learnerRank,
  learnerScore,
  badLearnerReason,
  selectLearnerLeads,
} = require("../src/services/brain/voice31DayLearner");

const DEALER_ID = "dlr_driveus";
const PREFIX = "lead_learn31_";
const failures = [];

function fail(message) {
  failures.push(message);
}

function check(ok, message) {
  if (!ok) fail(message);
}

const fixtures = [
  { id: `${PREFIX}normal`, status: "NEW", onLot: 0, phone: "+1555013101", buyer: "Do you have a truck?" },
  { id: `${PREFIX}appt`, status: "APPOINTMENT", onLot: 0, phone: "+1555013102", buyer: "Can I come Saturday?" },
  { id: `${PREFIX}here`, status: "NEW", onLot: 1, phone: "+1555013103", buyer: "I am here for the visit." },
  { id: `${PREFIX}sold`, status: "CLOSED", onLot: 1, phone: "+1555013104", buyer: "I bought the truck." },
  { id: `${PREFIX}stopby`, status: "NEW", onLot: 0, phone: "+1555013105", buyer: "Can I stop by tomorrow?" },
  { id: `${PREFIX}stop`, status: "NEW", onLot: 0, phone: "+1555013106", buyer: "STOP" },
  { id: `${PREFIX}short`, status: "NEW", onLot: 0, phone: "+1555013107", buyer: "Hello?" },
];

async function cleanup() {
  const ids = fixtures.map((row) => row.id);
  await pool.query(`DELETE FROM conversation_messages WHERE lead_id IN (${ids.map(() => "?").join(",")})`, ids);
  await pool.query(`DELETE FROM voice_calls WHERE lead_id IN (${ids.map(() => "?").join(",")})`, ids);
  await pool.query(`DELETE FROM leads WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
}

async function insertFixtures() {
  for (const row of fixtures) {
    await pool.query(
      `INSERT INTO leads (id, customer_name, customer_phone, status, dealership_id, on_lot)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [row.id, "Learner Test", row.phone, row.status, DEALER_ID, row.onLot]
    );
    const lines = [
      ["CUSTOMER", row.buyer],
      ["AI", "Yes, we can help with that."],
      ["CUSTOMER", "What time are you open?"],
      ["AI", "We are open 10 AM to 7 PM."],
    ];
    for (let i = 0; i < lines.length; i += 1) {
      await pool.query(
        `INSERT INTO conversation_messages (id, lead_id, sender_type, channel, message)
         VALUES (?, ?, ?, 'voice', ?)`,
        [`${row.id}_m${i}`, row.id, lines[i][0], lines[i][1]]
      );
    }
  }

  await pool.query(
    `INSERT INTO voice_calls
       (id, dealership_id, lead_id, from_number, status, duration_seconds, missed, started_at, ended_at)
     VALUES (?, ?, ?, ?, 'completed', 80, 0, DATE_SUB(NOW(), INTERVAL 80 SECOND), NOW())`,
    ["learn31_call_ok", DEALER_ID, `${PREFIX}stopby`, "+1555013105"]
  );
  await pool.query(
    `INSERT INTO voice_calls
       (id, dealership_id, lead_id, from_number, status, duration_seconds, missed, started_at, ended_at)
     VALUES (?, ?, ?, ?, 'completed', 12, 0, DATE_SUB(NOW(), INTERVAL 12 SECOND), NOW())`,
    ["learn31_call_short", DEALER_ID, `${PREFIX}short`, "+1555013107"]
  );
}

async function main() {
  check(learnerRank({ isSold: true, hasHere: true, hasAppt: true }) === 4, "sold must rank first");
  check(learnerRank({ hasHere: true, hasAppt: true }) === 3, "HERE must rank above appointment");
  check(learnerRank({ hasAppt: true }) === 2, "appointment must rank above normal");
  check(learnerRank({}) === 1, "normal rank is 1");
  check(learnerScore(4) > learnerScore(3) && learnerScore(3) > learnerScore(2) && learnerScore(2) > learnerScore(1), "scores must follow rank");

  check(!isWholeMessageOptOut("Can I stop by tomorrow?"), "stop by must stay learnable");
  check(!isWholeMessageOptOut("please stop by the lot"), "stop by must not be treated as opt-out");
  check(isWholeMessageOptOut("STOP"), "whole-message STOP is an opt-out");
  check(isWholeMessageOptOut("stop."), "STOP with punctuation is an opt-out");
  check(isWholeMessageOptOut("alto"), "alto is an opt-out");
  check(!isAngryBuyerText("Can I stop by tomorrow?"), "a visit request is not angry");
  check(isAngryBuyerText("this is a waste of time"), "angry caller is skipped");

  check(callIsBadForLearning({ status: "completed", duration_seconds: 12 }), "known duration under 25 seconds is bad");
  check(!callIsBadForLearning({ status: "completed", duration_seconds: 0 }), "unknown duration 0 is not treated as short");
  check(
    !callIsBadForLearning({
      status: "completed",
      duration_seconds: 0,
      started_at: "2026-12-31T10:00:00",
      ended_at: "2026-12-31T10:01:00",
    }),
    "a 60-second span is long enough"
  );
  check(callIsBadForLearning({ status: "missed", duration_seconds: 40, missed: 1 }), "missed call is bad");
  check(callIsBadForLearning({ status: "failed", duration_seconds: 40 }), "failed call is bad");

  check(
    badLearnerReason({
      messages: [
        { sender_type: "CUSTOMER", message: "Can I stop by tomorrow?" },
        { sender_type: "AI", message: "Yes, tomorrow works." },
      ],
      calls: [{ status: "completed", duration_seconds: 90 }],
    }) === "",
    "a normal stop-by call stays learnable"
  );
  check(
    badLearnerReason({
      messages: [{ sender_type: "CUSTOMER", message: "STOP" }],
    }) === "OPTED_OUT",
    "whole-message STOP is skipped"
  );
  check(
    badLearnerReason({
      lead: { opted_out: 1 },
      messages: [{ sender_type: "CUSTOMER", message: "Do you have a truck?" }],
    }) === "OPTED_OUT",
    "opted-out lead is skipped"
  );
  check(
    badLearnerReason({
      messages: [
        { sender_type: "CUSTOMER", message: "this is useless" },
        { sender_type: "AI", message: "Sorry about that." },
      ],
    }) === "ANGRY_CALLER",
    "angry caller is skipped"
  );
  check(
    badLearnerReason({
      messages: [
        { sender_type: "CUSTOMER", message: "Hello?" },
        { sender_type: "AI", message: "Sorry, I didn't quite catch that." },
      ],
      calls: [{ status: "completed", duration_seconds: 40 }],
    }) === "FAILED_CALL",
    "a missed listen is skipped"
  );
  check(
    badLearnerReason({
      messages: [
        { sender_type: "CUSTOMER", message: "¿Hola?" },
        { sender_type: "AI", message: "Disculpe, no le escuché bien. ¿En qué le puedo ayudar?" },
      ],
      calls: [{ status: "completed", duration_seconds: 40 }],
    }) === "FAILED_CALL",
    "a Spanish missed listen is skipped"
  );
  check(
    badLearnerReason({
      messages: [
        { sender_type: "CUSTOMER", message: "Hello?" },
        { sender_type: "AI", message: "Hi, how can I help?" },
      ],
      calls: [{ status: "completed", duration_seconds: 10 }],
    }) === "SHORT_OR_FAILED_CALL",
    "a short call is skipped"
  );
  check(
    badLearnerReason({
      messages: [
        { sender_type: "CUSTOMER", message: "Do you have a truck?" },
        { sender_type: "AI", message: "Yes, we have two." },
      ],
      calls: [
        { status: "missed", missed: 1, duration_seconds: 0 },
        { status: "completed", duration_seconds: 70 },
      ],
    }) === "",
    "a later good call keeps the lead"
  );

  await cleanup();
  await insertFixtures();
  try {
    const leads = await selectLearnerLeads(DEALER_ID);
    const ranks = leads.map((lead) =>
      learnerRank({
        isSold: Boolean(Number(lead.is_sold)) || String(lead.status || "").toUpperCase() === "CLOSED",
        hasHere: Boolean(Number(lead.has_here)),
        hasAppt: Boolean(Number(lead.has_appt)) || String(lead.status || "").toUpperCase() === "APPOINTMENT",
      })
    );
    for (let i = 1; i < ranks.length; i += 1) {
      if (ranks[i] > ranks[i - 1]) {
        fail(`ranking went up at position ${i}: ${ranks.join(",")}`);
        break;
      }
    }

    const mine = leads.filter((lead) => String(lead.lead_id).startsWith(PREFIX));
    const order = mine.map((lead) => lead.lead_id);
    const soldAt = order.indexOf(`${PREFIX}sold`);
    const hereAt = order.indexOf(`${PREFIX}here`);
    const apptAt = order.indexOf(`${PREFIX}appt`);
    const normalAt = order.indexOf(`${PREFIX}normal`);
    check(soldAt >= 0 && hereAt >= 0 && apptAt >= 0 && normalAt >= 0, `fixture leads missing from ranking: ${order.join(",")}`);
    check(soldAt < hereAt && hereAt < apptAt && apptAt < normalAt, `fixture order was ${order.join(" → ")}`);

    const sold = mine.find((lead) => lead.lead_id === `${PREFIX}sold`);
    const here = mine.find((lead) => lead.lead_id === `${PREFIX}here`);
    const appt = mine.find((lead) => lead.lead_id === `${PREFIX}appt`);
    const normal = mine.find((lead) => lead.lead_id === `${PREFIX}normal`);
    check(sold && Number(sold.is_sold) === 1, "sold fixture was not marked sold");
    check(here && Number(here.has_here) === 1 && Number(here.is_sold) === 0, "HERE fixture was not marked HERE");
    check(appt && Number(appt.has_appt) === 0 && String(appt.status) === "APPOINTMENT", "appointment fixture status missing");
    check(normal && Number(normal.is_sold) === 0 && Number(normal.has_here) === 0, "normal fixture was ranked too high");

    const [stopByMsgs] = await pool.query(
      `SELECT sender_type, message FROM conversation_messages WHERE lead_id = ? ORDER BY created_at ASC`,
      [`${PREFIX}stopby`]
    );
    const [stopByCalls] = await pool.query(
      `SELECT status, duration_seconds, missed, started_at, ended_at FROM voice_calls WHERE lead_id = ?`,
      [`${PREFIX}stopby`]
    );
    check(badLearnerReason({ messages: stopByMsgs, calls: stopByCalls }) === "", "stop by fixture was skipped");

    const [shortCalls] = await pool.query(
      `SELECT status, duration_seconds, missed, started_at, ended_at FROM voice_calls WHERE lead_id = ?`,
      [`${PREFIX}short`]
    );
    check(
      badLearnerReason({
        messages: [{ sender_type: "CUSTOMER", message: "Hello?" }],
        calls: shortCalls,
      }) === "SHORT_OR_FAILED_CALL",
      "short fixture call was not skipped"
    );
  } finally {
    await cleanup();
  }

  if (failures.length) {
    console.error(`FAIL ${failures.length}`);
    for (const message of failures) console.error(`- ${message}`);
    process.exitCode = 1;
    return;
  }
  console.log("PASS 31-day learner ranking and skip rules");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await cleanup();
    } catch {
      /* ignore */
    }
    await pool.end();
  });
