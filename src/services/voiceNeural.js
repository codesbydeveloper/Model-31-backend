/**
 * Neural & generative voice per carrier.
 * Spanish uses US Latin American voices (es-US), never Spain (es-ES),
 * except Sinch Voice Relay which only lists Spanish as es-ES.
 */

const DEFAULT_TWILIO_VOICE =
  String(process.env.TWILIO_VOICE_NAME || "").trim() || "Google.en-US-Neural2-F";
const DEFAULT_TWILIO_VOICE_ES =
  String(process.env.TWILIO_VOICE_NAME_ES || "").trim() || "Google.es-US-Neural2-B";
const DEFAULT_SPEAKING_RATE =
  String(process.env.TWILIO_VOICE_RATE || "").trim() || "107%";
const DEFAULT_TELNYX_VOICE =
  String(process.env.TELNYX_VOICE_NAME || "").trim() || "Polly.Joanna-Generative";
const DEFAULT_TELNYX_VOICE_ES =
  String(process.env.TELNYX_VOICE_NAME_ES || "").trim() || "Polly.Pedro-Neural";
const DEFAULT_PLIVO_VOICE =
  String(process.env.PLIVO_VOICE_NAME || "").trim() || "Polly.Joanna-Neural";
const DEFAULT_PLIVO_VOICE_ES =
  String(process.env.PLIVO_VOICE_NAME_ES || "").trim() || "Polly.Pedro-Neural";

const VOICES = {
  twilio: {
    carrier: "twilio",
    verb: "Say",
    voice: DEFAULT_TWILIO_VOICE,
    language: "en-US",
    rate: DEFAULT_SPEAKING_RATE,
    tier: "neural2",
  },
  twilioEs: {
    carrier: "twilio",
    verb: "Say",
    voice: DEFAULT_TWILIO_VOICE_ES,
    language: "es-US",
    rate: DEFAULT_SPEAKING_RATE,
    tier: "neural2",
  },
  telnyx: {
    carrier: "telnyx",
    verb: "Say",
    voice: DEFAULT_TELNYX_VOICE,
    language: "en-US",
    rate: "107%",
    tier: "generative",
  },
  telnyxEs: {
    carrier: "telnyx",
    verb: "Say",
    voice: DEFAULT_TELNYX_VOICE_ES,
    language: "es-US",
    tier: "neural",
  },
  plivo: {
    carrier: "plivo",
    verb: "Speak",
    voice: DEFAULT_PLIVO_VOICE,
    language: "en-US",
    rate: "107%",
    tier: "neural",
  },
  plivoEs: {
    carrier: "plivo",
    verb: "Speak",
    voice: DEFAULT_PLIVO_VOICE_ES,
    language: "es-US",
    tier: "neural",
  },
  bandwidth: {
    carrier: "bandwidth",
    verb: "SpeakSentence",
    voice: "ruth",
    language: "en_US",
    tier: "neural",
  },
  bandwidthEs: {
    carrier: "bandwidth",
    verb: "SpeakSentence",
    voice: "lupe",
    language: "es_US",
    gatherLanguage: "es-US",
    tier: "neural",
  },
  sinch: {
    carrier: "sinch",
    verb: "say",
    voice: "Joanna",
    language: "en-US",
    voiceName: "Joanna_3",
    tier: "neural",
  },
  sinchEs: {
    carrier: "sinch",
    verb: "say",
    voice: "Lupe",
    language: "es-ES",
    voiceName: "Lupe_3",
    gatherLanguage: "es-ES",
    tier: "neural",
    note: "Voice Relay STT lists Spanish as es-ES (Spain), not es-US.",
  },
};

function carrierKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function isSpanishLang(language) {
  const v = String(language || "")
    .trim()
    .toLowerCase();
  return v === "es" || v.startsWith("es-");
}

function neuralVoice(carrier, language = "en") {
  const key = carrierKey(carrier);
  if (isSpanishLang(language)) {
    if (key === "twilio") return VOICES.twilioEs;
    if (VOICES[`${key}Es`]) return VOICES[`${key}Es`];
  }
  return VOICES[key] || VOICES.twilio;
}

function supportsProsodyRate(voiceName) {
  const v = String(voiceName || "");
  if (/generative/i.test(v)) return false;
  return /neural2|neural|wavenet/i.test(v);
}

function twilioSayOpen(language = "en") {
  const chosen = neuralVoice("twilio", language);
  return `<Say language="${chosen.language}" voice="${chosen.voice}">`;
}

function twilioSayXml(escapedText, language = "en") {
  const chosen = neuralVoice("twilio", language);
  const open = twilioSayOpen(language);
  if (chosen.rate && supportsProsodyRate(chosen.voice)) {
    return `${open}<prosody rate="${chosen.rate}">${escapedText}</prosody></Say>`;
  }
  return `${open}${escapedText}</Say>`;
}

function speechLocale(carrier, language = "en") {
  const chosen = neuralVoice(carrier, language);
  return chosen.gatherLanguage || chosen.language || (isSpanishLang(language) ? "es-US" : "en-US");
}

function carrierSayXml(carrier, escapedText, language = "en") {
  const key = carrierKey(carrier);
  if (key === "twilio" || !key) return twilioSayXml(escapedText, language);
  const chosen = neuralVoice(key, language);
  if (key === "plivo") {
    return `<Speak voice="${chosen.voice}" language="${chosen.language}">${escapedText}</Speak>`;
  }
  return `<Say language="${chosen.language}" voice="${chosen.voice}">${escapedText}</Say>`;
}

// Played in the other language's voice, after the greeting in the call language.
const LANG_PROMPT_FOR_ENGLISH_CALL = "Para español, oprima 2 o diga español.";
const LANG_PROMPT_FOR_SPANISH_CALL = "For English, press one or say English.";

/**
 * Greeting speech parts. The language prompt is its own part so the carrier
 * can speak it with that language's voice. Other lines stay one part.
 */
function greetingSpeechParts(say, language = "en") {
  const spoken = String(say || "").trim();
  const callLang = isSpanishLang(language) ? "es" : "en";
  if (!spoken) return [];
  const prompt = callLang === "es" ? LANG_PROMPT_FOR_SPANISH_CALL : LANG_PROMPT_FOR_ENGLISH_CALL;
  if (spoken.endsWith(prompt)) {
    const main = spoken.slice(0, spoken.length - prompt.length).trim();
    if (main) {
      return [
        { text: main, language: callLang },
        { text: prompt, language: callLang === "es" ? "en" : "es" },
      ];
    }
  }
  return [{ text: spoken, language: callLang }];
}

function spokenLineXml(carrier, spokenText, language, escapeText) {
  const escape = typeof escapeText === "function" ? escapeText : (value) => String(value || "");
  const { pronounceForSpeech } = require("./voicePronounce");
  return greetingSpeechParts(spokenText, language)
    .map((part) => carrierSayXml(carrier, escape(pronounceForSpeech(part.text, part.language)), part.language))
    .join("");
}

module.exports = {
  VOICES,
  neuralVoice,
  isSpanishLang,
  speechLocale,
  supportsProsodyRate,
  twilioSayOpen,
  twilioSayXml,
  carrierSayXml,
  LANG_PROMPT_FOR_ENGLISH_CALL,
  LANG_PROMPT_FOR_SPANISH_CALL,
  greetingSpeechParts,
  spokenLineXml,
};
