/**
 * "$1 less?" gets a friendly reply and does not restate the car or price.
 * A real lowball is not treated as a $1 nudge.
 *
 *   node scripts/testDollarLess.js
 */
require("dotenv").config({ quiet: true });

const transferAlert = require("../src/services/voiceTransferAlert");
transferAlert.sendBuyerMissedSms = async () => ({ sent: false, reason: "SIMULATION" });
transferAlert.sendCloserCallbackSms = async () => ({ sent: false, reason: "SIMULATION" });

const pool = require("../src/config/database");
const voiceEngine = require("../src/services/voiceEngine");

const DEALER_ID = "dlr_driveus";
const DEALER_LINE = "+13055550000";
const PREFIX = "mv_dollar_";
const CALL_PREFIX = "vdollar_";
const PHONE = "+13055550191";
const failures = [];

function fail(message) {
  failures.push(message);
}

async function cleanup() {
  const [leads] = await pool.query(
    "SELECT id FROM leads WHERE dealership_id = ? AND customer_phone = ?",
    [DEALER_ID, PHONE]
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
  await pool.query(
    `INSERT INTO merchandising_vehicles
      (id, dealership_id, stock_number, year, make, model, trim, mileage, color, vehicle, price, min_price, status)
     VALUES (?, ?, 'DOLLARF150', 2024, 'Ford', 'F-150', 'XLT', 9800, 'Oxford White', '2024 Ford F-150 XLT', 44900, 43200, 'LIVE')`,
    [`${PREFIX}f150`, DEALER_ID]
  );
}

async function main() {
  if (voiceEngine.isDollarNudge("$10 less?")) fail("$10 less was treated as a $1 nudge");
  if (voiceEngine.isDollarNudge("Can you do $1,000 less?")) fail("$1,000 less was treated as a $1 nudge");
  if (!voiceEngine.isDollarNudge("$1 less?")) fail("$1 less was not recognized");
  if (!voiceEngine.isDollarNudge("If I give you $1 less, will you sell me the car?")) {
    fail("the full $1 less question was not recognized");
  }

  await cleanup();
  await seed();
  try {
    const start = await voiceEngine.startCall({
      callId: `${CALL_PREFIX}en`,
      dealershipId: DEALER_ID,
      from: PHONE,
      to: DEALER_LINE,
      carrier: "twilio",
    });
    if (!start?.callId) fail("English call did not start");
    await voiceEngine.handleTurn(start.callId, "Tell me about the Ford F-150");
    const first = await voiceEngine.handleTurn(start.callId, "If I give you $1 less, will you sell me the car?");
    if (!/like your style/i.test(first.say || "")) fail(`English $1 reply was "${first.say}"`);
    if (/\$|f-?150|44,?900/i.test(first.say || "")) fail(`English $1 reply restated the car or price: ${first.say}`);
    const second = await voiceEngine.handleTurn(start.callId, "$1 less?");
    if (!/in person/i.test(second.say || "")) fail(`second English $1 reply was "${second.say}"`);
    if (/\$|f-?150|44,?900/i.test(second.say || "")) fail(`second English $1 reply restated the car or price: ${second.say}`);
    const lowball = await voiceEngine.handleTurn(start.callId, "Can we meet at $42,000?");
    if (/like your style/i.test(lowball.say || "")) fail("a real lowball used the $1 reply");
    if (/\$42,?000|\$43,?199|\$42,000/.test(lowball.say || "")) fail(`a real lowball went under the floor: ${lowball.say}`);

    const spanish = await voiceEngine.startCall({
      callId: `${CALL_PREFIX}es`,
      dealershipId: DEALER_ID,
      from: "+13055550192",
      to: DEALER_LINE,
      carrier: "twilio",
    });
    await voiceEngine.handleTurn(spanish.callId, "Hola, busco la Ford F-150");
    const esReply = await voiceEngine.handleTurn(spanish.callId, "Si le doy un dolar menos, me vende el carro?");
    if (esReply.language !== "es") fail("Spanish $1 ask did not stay in Spanish");
    if (!/me gusta su estilo/i.test(esReply.say || "")) fail(`Spanish $1 reply was "${esReply.say}"`);
    if (/\$|f-?150|44|900/i.test(esReply.say || "")) fail(`Spanish $1 reply restated the car or price: ${esReply.say}`);
  } finally {
    const [leads] = await pool.query(
      "SELECT id FROM leads WHERE dealership_id = ? AND customer_phone IN (?, ?)",
      [DEALER_ID, PHONE, "+13055550192"]
    );
    const ids = leads.map((row) => row.id);
    if (ids.length) {
      await pool.query("DELETE FROM conversation_messages WHERE lead_id IN (?)", [ids]);
      await pool.query("DELETE FROM appointments WHERE lead_id IN (?)", [ids]);
      await pool.query("DELETE FROM leads WHERE id IN (?)", [ids]);
    }
    await cleanup();
    await pool.end();
  }

  if (failures.length) {
    console.error(`$1 less check failed (${failures.length}):`);
    for (const item of failures) console.error(`- ${item}`);
    process.exit(1);
  }
  console.log("$1 less check passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
