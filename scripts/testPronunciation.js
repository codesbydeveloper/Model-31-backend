/**
 * Pronunciation stays on the spoken phone line.
 * Saved replies keep "F-150" and "$44,900".
 *
 *   node scripts/testPronunciation.js
 */
const twilio = require("../src/services/voiceTwilioAdapter");
const telnyx = require("../src/services/voiceTelnyxAdapter");
const plivo = require("../src/services/voicePlivoAdapter");
const { pronounceForSpeech, writtenFromSpeech } = require("../src/services/voicePronounce");

const failures = [];
function fail(message) {
  failures.push(message);
}

function spokenWords(xml) {
  return String(xml || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

const written = "Yes, we've got a 2024 Ford F-150 XLT, a Toyota RAV4 and a Honda CR-V at $44,900 plus tax and dealer fees.";
const spanish = "Sí, tenemos un 2024 Ford F-150 XLT en cuarenta y cuatro mil novecientos dólares.";

if (pronounceForSpeech(written, "en") === written) fail("English spoken line was left unchanged");
if (!/F one fifty/.test(pronounceForSpeech(written, "en"))) fail("F-150 was not spoken as F one fifty");
if (!/X L T/.test(pronounceForSpeech(written, "en"))) fail("XLT was not spoken as X L T");
if (!/Rav Four/.test(pronounceForSpeech(written, "en"))) fail("RAV4 was not spoken as Rav Four");
if (!/C R V/.test(pronounceForSpeech(written, "en"))) fail("CR-V was not spoken as C R V");
if (!/forty-four thousand nine hundred dollars/.test(pronounceForSpeech(written, "en"))) {
  fail("English price was not spoken as words");
}
if (/\$44,900|F-150|RAV4|CR-V|\bXLT\b/.test(pronounceForSpeech(written, "en"))) {
  fail("English spoken line still has the written model or price");
}
if (!/9,800 miles/.test(pronounceForSpeech("It has 9,800 miles.", "en"))) fail("Mileage was changed");
if (!/2024/.test(pronounceForSpeech(written, "en"))) fail("Model year was changed");
if (writtenFromSpeech(pronounceForSpeech(written, "en")) !== written.replace(/\bRAV4\b/, "RAV4")) {
  const back = writtenFromSpeech(pronounceForSpeech(written, "en"));
  if (!/F-150/.test(back) || !/\$44,900/.test(back) || !/RAV4/.test(back) || !/CR-V/.test(back) || !/XLT/.test(back)) {
    fail(`Spoken line did not map back to the written reply: ${back}`);
  }
}
if (!/F one fifty/.test(pronounceForSpeech(spanish, "es"))) fail("Spanish line did not pronounce F-150");
if (!/cuarenta y cuatro mil novecientos dólares/.test(pronounceForSpeech(spanish, "es"))) {
  fail("Spanish price words were changed");
}
if (pronounceForSpeech(pronounceForSpeech(written, "en"), "en") !== pronounceForSpeech(written, "en")) {
  fail("Pronouncing an already spoken line changed it again");
}

const carriers = [
  ["twilio", (say, language) => twilio.sayXml(say, language)],
  ["telnyx", (say, language) => telnyx.sayXml(say, language)],
  ["plivo", (say, language) => plivo.speakXml(say, language)],
];

for (const [name, render] of carriers) {
  const xml = render(written, "en");
  const words = spokenWords(xml);
  if (!/F one fifty/.test(words) || !/forty-four thousand nine hundred dollars/.test(words)) {
    fail(`${name}: spoken XML was "${words}"`);
  }
  if (/\$44,900|\bF-150\b/.test(words)) fail(`${name}: spoken XML still has the written form`);
  if (written !== "Yes, we've got a 2024 Ford F-150 XLT, a Toyota RAV4 and a Honda CR-V at $44,900 plus tax and dealer fees.") {
    fail("Written reply was mutated");
  }
}

if (failures.length) {
  console.error(`Pronunciation check failed (${failures.length}):`);
  for (const item of failures) console.error(`- ${item}`);
  process.exit(1);
}

console.log("Pronunciation check passed: spoken line only, Twilio, Telnyx and Plivo.");
console.log(pronounceForSpeech(written, "en"));
