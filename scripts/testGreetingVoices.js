/**
 * Greeting language prompts must be spoken in their own voice.
 *
 *   node scripts/testGreetingVoices.js
 *
 * English call: "Para español, oprima 2 o diga español." uses the Spanish voice.
 * Spanish call: "For English, press one or say English." uses the English voice.
 * Checked on Twilio, Telnyx and Plivo. The saved greeting text stays one line.
 */
const twilio = require("../src/services/voiceTwilioAdapter");
const telnyx = require("../src/services/voiceTelnyxAdapter");
const plivo = require("../src/services/voicePlivoAdapter");
const { greetingFor } = require("../src/services/voiceEngine");
const {
  neuralVoice,
  LANG_PROMPT_FOR_ENGLISH_CALL,
  LANG_PROMPT_FOR_SPANISH_CALL,
} = require("../src/services/voiceNeural");

const failures = [];

function fail(message) {
  failures.push(message);
}

function tags(xml, tag) {
  const re = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, "gi");
  return [...String(xml).matchAll(re)].map((match) => ({
    attrs: match[1],
    text: match[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(),
  }));
}

function attr(attrs, name) {
  const match = String(attrs || "").match(new RegExp(`\\b${name}="([^"]*)"`, "i"));
  return match ? match[1] : "";
}

function checkCarrier(name, tag, render, callLang) {
  const greeting = greetingFor("", {}, callLang);
  const xml = render(greeting, callLang);
  const spoken = tags(xml, tag);
  const mainVoice = neuralVoice(name, callLang);
  const promptLang = callLang === "es" ? "en" : "es";
  const promptVoice = neuralVoice(name, promptLang);
  const prompt = callLang === "es" ? LANG_PROMPT_FOR_SPANISH_CALL : LANG_PROMPT_FOR_ENGLISH_CALL;
  const mainText = callLang === "es"
    ? greeting.slice(0, greeting.length - LANG_PROMPT_FOR_SPANISH_CALL.length).trim()
    : greeting.slice(0, greeting.length - LANG_PROMPT_FOR_ENGLISH_CALL.length).trim();

  if (spoken.length !== 2) {
    fail(`${name} ${callLang}: expected 2 ${tag} tags, got ${spoken.length}`);
    return;
  }
  if (spoken[0].text !== mainText) fail(`${name} ${callLang}: first line was "${spoken[0].text}"`);
  if (attr(spoken[0].attrs, "voice") !== mainVoice.voice) {
    fail(`${name} ${callLang}: greeting voice was ${attr(spoken[0].attrs, "voice") || "(none)"}`);
  }
  if (attr(spoken[0].attrs, "language") !== mainVoice.language) {
    fail(`${name} ${callLang}: greeting language was ${attr(spoken[0].attrs, "language") || "(none)"}`);
  }
  if (spoken[1].text !== prompt) fail(`${name} ${callLang}: language prompt was "${spoken[1].text}"`);
  if (attr(spoken[1].attrs, "voice") !== promptVoice.voice) {
    fail(`${name} ${callLang}: prompt voice was ${attr(spoken[1].attrs, "voice") || "(none)"}`);
  }
  if (attr(spoken[1].attrs, "language") !== promptVoice.language) {
    fail(`${name} ${callLang}: prompt language was ${attr(spoken[1].attrs, "language") || "(none)"}`);
  }
  if (spoken[0].text.includes(prompt) || spoken[1].text.includes(mainText.slice(0, 24))) {
    fail(`${name} ${callLang}: the two voices were mixed into one line`);
  }
  if (/<\/?(?:Say|Speak|prosody)\b/i.test(spoken.map((part) => part.text).join(" "))) {
    fail(`${name} ${callLang}: an XML tag would be read aloud`);
  }
}

function checkPlainLine(name, tag, render) {
  const xml = render("The F-150 is still available.", "en");
  const spoken = tags(xml, tag);
  if (spoken.length !== 1) fail(`${name}: a normal reply should stay one ${tag}, got ${spoken.length}`);
}

const carriers = [
  ["twilio", "Say", (say, language) => twilio.sayXml(say, language)],
  ["telnyx", "Say", (say, language) => telnyx.sayXml(say, language)],
  ["plivo", "Speak", (say, language) => plivo.speakXml(say, language)],
];

for (const [name, tag, render] of carriers) {
  checkCarrier(name, tag, render, "en");
  checkCarrier(name, tag, render, "es");
  checkPlainLine(name, tag, render);
}

const expectedVoices = {
  twilio: { es: "Google.es-US-Neural2-B", en: "Google.en-US-Neural2-F" },
  telnyx: { es: "Polly.Pedro-Neural", en: "Polly.Joanna-Generative" },
  plivo: { es: "Polly.Pedro-Neural", en: "Polly.Joanna-Neural" },
};
for (const [carrier, voices] of Object.entries(expectedVoices)) {
  const spanishVoice = neuralVoice(carrier, "es");
  const englishVoice = neuralVoice(carrier, "en");
  if (spanishVoice.voice !== voices.es) {
    fail(`${carrier} Spanish voice is ${spanishVoice.voice}, expected ${voices.es}`);
  }
  if (englishVoice.voice !== voices.en) {
    fail(`${carrier} English voice is ${englishVoice.voice}, expected ${voices.en}`);
  }
}

if (failures.length) {
  console.error(`Greeting voice check failed (${failures.length}):`);
  for (const item of failures) console.error(`- ${item}`);
  process.exit(1);
}

console.log("Greeting voice check passed: Twilio, Telnyx and Plivo.");
console.log(`English call prompt: ${LANG_PROMPT_FOR_ENGLISH_CALL}`);
console.log(`Spanish call prompt: ${LANG_PROMPT_FOR_SPANISH_CALL}`);
