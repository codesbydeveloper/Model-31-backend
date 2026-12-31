/**
 * Closing goodbye must use the same neural voice as the call,
 * and no XML tag may be read aloud.
 *
 *   node scripts/testGoodbyeVoice.js
 */
const twilio = require("../src/services/voiceTwilioAdapter");
const telnyx = require("../src/services/voiceTelnyxAdapter");
const plivo = require("../src/services/voicePlivoAdapter");
const { neuralVoice } = require("../src/services/voiceNeural");
const { sanitizeVoiceOutput } = require("../src/services/brain/voicePromptLayer");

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
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function speechTags(xml, tag) {
  return [...String(xml).matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, "gi"))];
}

const carriers = [
  ["twilio", "Say", (action) => twilio.actionToTwiml(action, "goodbye_check")],
  ["telnyx", "Say", (action) => telnyx.actionToTexml(action, "goodbye_check")],
  ["plivo", "Speak", (action) => plivo.actionToPlivoXml(action, "goodbye_check")],
];

const lines = [
  ["en", "Thanks for calling. Have a great day!"],
  ["es", "Gracias por llamar. Adiós."],
  ["en", 'Thanks for calling. <Say voice="alice">Goodbye.</Say>'],
  ["es", 'Gracias. <prosody rate="90%">Adiós.</prosody>'],
];

for (const [carrier, tag, render] of carriers) {
  for (const [language, say] of lines) {
    const xml = render({ action: "hangup", say, language });
    const expected = neuralVoice(carrier, language);
    const tags = speechTags(xml, tag);
    const words = spokenWords(xml);
    const clean = sanitizeVoiceOutput(say);

    if (!tags.length) fail(`${carrier} ${language}: goodbye had no ${tag}`);
    for (const part of tags) {
      if (!part[1].includes(`voice="${expected.voice}"`)) {
        fail(`${carrier} ${language}: goodbye voice was not ${expected.voice}`);
      }
      if (!part[1].includes(`language="${expected.language}"`)) {
        fail(`${carrier} ${language}: goodbye language was not ${expected.language}`);
      }
    }
    if (!/<Hangup\s*\/>/.test(xml)) fail(`${carrier} ${language}: hangup tag missing`);
    if (words !== clean) fail(`${carrier} ${language}: spoken goodbye was "${words}"`);
    if (/<\/?(?:Say|Speak|prosody|Hangup)\b/i.test(words)) {
      fail(`${carrier} ${language}: an XML tag would be read aloud`);
    }
    if (/&lt;\/?(?:Say|Speak|prosody)\b/i.test(xml)) {
      fail(`${carrier} ${language}: an escaped XML tag would be read aloud`);
    }
  }

  const silent = render({ action: "hangup", say: "", language: "es" });
  if (speechTags(silent, tag).length) fail(`${carrier}: empty goodbye should hang up without speaking`);
}

if (failures.length) {
  console.error(`Goodbye voice check failed (${failures.length}):`);
  for (const item of failures) console.error(`- ${item}`);
  process.exit(1);
}

console.log("Goodbye voice check passed: Twilio, Telnyx and Plivo.");
console.log("English and Spanish goodbyes use the call neural voice, and XML tags are not spoken.");
