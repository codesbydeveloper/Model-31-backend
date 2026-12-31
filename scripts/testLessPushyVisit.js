/**
 * Visit invites stay off out-of-stock turns and cool down for two turns.
 *
 *   node scripts/testLessPushyVisit.js
 */
require("dotenv").config({ quiet: true });
const pool = require("../src/config/database");
const { softenVisitPitch, rememberReply, endCallState, isVisitPitch } = require("../src/services/voiceBrowse");
const { pushyVisitPitch } = require("./simAuditRules");

const DEALER_ID = "dlr_driveus";
const PREFIX = "mv_pushy_";
const failures = [];

function fail(message) {
  failures.push(message);
}

async function cleanup() {
  await pool.query("DELETE FROM merchandising_vehicles WHERE id LIKE ?", [`${PREFIX}%`]);
}

async function seed() {
  const cars = [
    ["f150", "PUSHYF150", 2024, "Ford", "F-150", "XLT", 44900, 43200, 9800, "Oxford White"],
    ["civic", "PUSHYCIVIC", 2023, "Honda", "Civic", "EX", 25900, 24500, 14200, "Silver"],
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

async function main() {
  await cleanup();
  await seed();
  const dealer = { id: DEALER_ID };
  try {
    const outCall = "pushy_out_of_stock";
    const outReply = await softenVisitPitch({
      dealer,
      callId: outCall,
      buyerText: "Do you have a Honda 2025?",
      reply: "I don't have a 2025 Honda. Want to come in and see what we have?",
    });
    if (isVisitPitch(outReply)) fail(`out-of-stock reply still pitched a visit: ${outReply}`);
    if (!/body style or budget/i.test(outReply)) fail(`out-of-stock reply did not ask body style or budget: ${outReply}`);
    endCallState(outCall);

    const coolCall = "pushy_cooldown";
    rememberReply(coolCall, "Yes, we've got a 2024 Ford F-150. Want to come in and see it?");
    const next = await softenVisitPitch({
      dealer,
      callId: coolCall,
      buyerText: "Tell me more about the F-150",
      reply: "The F-150 has 9,800 miles. Want to come in and see it?",
    });
    if (isVisitPitch(next)) fail(`visit pitch was repeated during the cooldown: ${next}`);
    rememberReply(coolCall, next);
    const later = await softenVisitPitch({
      dealer,
      callId: coolCall,
      buyerText: "What else can you tell me about the F-150?",
      reply: "It is an XLT. Want to come in this week?",
    });
    if (isVisitPitch(later)) fail(`visit pitch returned before the two-turn cooldown ended: ${later}`);
    endCallState(coolCall);

    const asked = await softenVisitPitch({
      dealer,
      callId: "pushy_asked",
      buyerText: "When can I stop by to see the F-150?",
      reply: "We're open 10 AM to 7 PM. Want to come in today?",
    });
    if (!isVisitPitch(asked) && !/10 AM/.test(asked)) fail(`a caller who asked to visit lost the hours answer: ${asked}`);
    endCallState("pushy_asked");

    const inventory = [
      { key: "f150", re: /\bf-?150\b/i },
      { key: "civic", re: /\bcivic\b/i },
    ];
    if (!pushyVisitPitch("Want to come in and see it?", "Do you have a Honda 2025?", { inventory })) {
      fail("audit missed a visit pitch on an out-of-stock ask");
    }
    if (!pushyVisitPitch("Want to come in?", "Tell me more about the F-150", {
      previousReplies: ["Yes, we've got the F-150. Want to come in and see it?"],
      inventory,
    })) {
      fail("audit missed a visit pitch inside the two-turn cooldown");
    }
    if (pushyVisitPitch("We're open 10 AM to 7 PM.", "When can I stop by?", { inventory })) {
      fail("audit treated a requested visit time as a pushy pitch");
    }
    if (pushyVisitPitch("We work with several lenders, so come in and we'll review your options.", "Do you have any financing options available for these trucks?", { inventory })) {
      fail("audit treated a financing question as an out-of-stock car ask");
    }
  } finally {
    await cleanup();
    await pool.end();
  }

  if (failures.length) {
    console.error(`Less-pushy visit check failed (${failures.length}):`);
    for (const item of failures) console.error(`- ${item}`);
    process.exit(1);
  }
  console.log("Less-pushy visit check passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
