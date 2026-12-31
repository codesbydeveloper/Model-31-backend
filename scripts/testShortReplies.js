/**
 * Mid-call phone replies stay at 2 sentences and 38 words.
 * The greeting may stay longer.
 *
 *   node scripts/testShortReplies.js
 */
const { speakForPhone, greetingFor } = require("../src/services/voiceEngine");

const failures = [];
function fail(message) {
  failures.push(message);
}

function words(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

const long =
  "Yes, we've got a 2024 Ford F-150 XLT with 9,800 miles at $44,900 plus tax and dealer fees. " +
  "It is Oxford White and ready for a test drive this week if you want to come by the lot. " +
  "Our team can also go over financing with several lenders when you arrive.";

const short = speakForPhone(long, { maxSentences: 2, maxWords: 38, maxChars: 280 });
if (short.split(/(?<=[.!?])\s+/).filter(Boolean).length > 2) fail(`short reply kept more than 2 sentences: ${short}`);
if (words(short) > 38) fail(`short reply was ${words(short)} words: ${short}`);
if (!/\$44,900/.test(short)) fail("short reply cut the price out of the first sentence");

const greeting = speakForPhone(greetingFor("", {}, "en"), { maxSentences: 0, maxWords: 60, maxChars: 0 });
if (!/Para español, oprima 2/.test(greeting)) fail("greeting lost the Spanish language prompt");
if (words(greeting) <= 2) fail("greeting was shortened like a mid-call reply");

const spanish = speakForPhone(
  "Sí, tenemos un 2024 Ford F-150 XLT con 9,800 millas en $44,900 más impuestos. ¿Quiere saber el millaje o el precio? También podemos agendar una visita cuando usted quiera venir al lote esta semana.",
  { maxSentences: 2, maxWords: 38, maxChars: 280 }
);
if (spanish.split(/(?<=[.!?])\s+/).filter(Boolean).length > 2) fail(`Spanish reply kept more than 2 sentences: ${spanish}`);
if (words(spanish) > 38) fail(`Spanish reply was ${words(spanish)} words: ${spanish}`);

if (failures.length) {
  console.error(`Short reply check failed (${failures.length}):`);
  for (const item of failures) console.error(`- ${item}`);
  process.exit(1);
}

console.log("Short reply check passed.");
console.log(short);
