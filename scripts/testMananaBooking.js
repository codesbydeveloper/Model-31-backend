/**
 * "mañana" said in one turn must stay the booking day when the next turn
 * is only a time. "de la mañana" means morning, not tomorrow.
 *
 *   node scripts/testMananaBooking.js
 */
const { emptyBookingMemory, collectBookingInfo, wantsAppointment } = require("../src/services/voiceAppointmentService");
const { partsInZone } = require("../src/utils/dealerClock");
const { sentenceDay, hasDayAndTime } = require("./simAuditRules");

const TZ = "America/New_York";
const failures = [];

function fail(message) {
  failures.push(message);
}

function dateKey(parts) {
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function addDays(parts, count) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + count));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

const today = partsInZone(new Date(), TZ);
const tomorrow = dateKey(addDays(today, 1));
const todayKey = dateKey(today);

function book(lines) {
  const memory = emptyBookingMemory("+13055550123");
  for (const line of lines) collectBookingInfo(memory, line, TZ, null);
  return memory;
}

const splitMorning = book(["Quiero ir mañana", "a las diez de la mañana"]);
if (splitMorning.slot?.date !== tomorrow) {
  fail(`mañana then "a las diez de la mañana" booked ${splitMorning.slot?.date || "nothing"}, expected ${tomorrow}`);
}
if (splitMorning.slot?.time !== "10:00 AM") {
  fail(`morning time was ${splitMorning.slot?.time || "missing"}`);
}

const splitPlain = book(["mañana", "a las tres de la tarde"]);
if (splitPlain.slot?.date !== tomorrow) {
  fail(`mañana then afternoon booked ${splitPlain.slot?.date || "nothing"}, expected ${tomorrow}`);
}

const sameTurn = book(["mañana a las diez de la mañana"]);
if (sameTurn.slot?.date !== tomorrow) {
  fail(`same-turn mañana booked ${sameTurn.slot?.date || "nothing"}, expected ${tomorrow}`);
}

const morningOnly = book(["a las diez de la mañana"]);
if (morningOnly.dayWord) {
  fail(`"de la mañana" was saved as the day "${morningOnly.dayWord}"`);
}
if (morningOnly.slot?.date && morningOnly.slot.date !== todayKey && morningOnly.slot.date !== tomorrow) {
  fail(`morning-only time booked an unexpected date ${morningOnly.slot.date}`);
}

const laterDay = book(["mañana", "el sábado a las once de la mañana"]);
if (laterDay.slot && new Date(`${laterDay.slot.date}T12:00:00Z`).getUTCDay() !== 6) {
  fail(`a later named day was replaced: ${laterDay.slot.date}`);
}

const todayIdx = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
if (sentenceDay("a las diez de la mañana", todayIdx) != null) {
  fail("audit treated \"de la mañana\" as a booking day");
}
if (sentenceDay("mañana", todayIdx) !== (todayIdx + 1) % 7) {
  fail("audit did not treat bare \"mañana\" as tomorrow");
}
if (hasDayAndTime("a las diez de la mañana")) {
  fail("audit treated a morning time as day plus time");
}
if (!hasDayAndTime("mañana a las diez de la mañana")) {
  fail("audit missed a real mañana booking with a morning time");
}
if (!wantsAppointment("Quiero ir a ver la F-150 mañana")) {
  fail("a visit request for mañana did not start booking");
}
if (wantsAppointment("a las diez de la mañana")) {
  fail("a morning time alone was treated as the day mañana");
}

if (failures.length) {
  console.error(`Mañana booking check failed (${failures.length}):`);
  for (const item of failures) console.error(`- ${item}`);
  process.exit(1);
}

console.log("Mañana booking check passed.");
console.log(`"mañana" then "a las diez de la mañana" stays on ${tomorrow} at 10:00 AM.`);
console.log('"de la mañana" is read as morning.');
