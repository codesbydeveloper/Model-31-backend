/**
 * STEP 6 / STEP 10.5-H neural & generative voice.
 * Each carrier uses its own best built-in natural voice.
 * Twilio is live now. Other carrier adapters pick these values in Step 11.
 */

const DEFAULT_TWILIO_VOICE =
  String(process.env.TWILIO_VOICE_NAME || "").trim() || "Google.en-US-Neural2-F";
const DEFAULT_SPEAKING_RATE =
  String(process.env.TWILIO_VOICE_RATE || "").trim() || "107%";

const VOICES = {
  twilio: {
    carrier: "twilio",
    verb: "Say",
    voice: DEFAULT_TWILIO_VOICE,
    language: "en-US",
    rate: DEFAULT_SPEAKING_RATE,
    tier: "neural2",
  },
  telnyx: {
    carrier: "telnyx",
    verb: "Say",
    voice: "Polly.Joanna-Generative",
    language: "en-US",
    rate: "107%",
    tier: "generative",
  },
  plivo: {
    carrier: "plivo",
    verb: "Speak",
    voice: "Polly.Joanna-Neural",
    language: "en-US",
    rate: "107%",
    tier: "neural",
  },
  bandwidth: {
    carrier: "bandwidth",
    verb: "SpeakSentence",
    voice: "ruth",
    language: "en_US",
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
};

function carrierKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function neuralVoice(carrier) {
  return VOICES[carrierKey(carrier)] || VOICES.twilio;
}

function supportsProsodyRate(voiceName) {
  const v = String(voiceName || "");
  if (/generative/i.test(v)) return false;
  return /neural2|neural|wavenet/i.test(v);
}

function twilioSayOpen() {
  const chosen = VOICES.twilio;
  return `<Say language="${chosen.language}" voice="${chosen.voice}">`;
}

function twilioSayXml(escapedText) {
  const chosen = VOICES.twilio;
  const open = twilioSayOpen();
  if (chosen.rate && supportsProsodyRate(chosen.voice)) {
    return `${open}<prosody rate="${chosen.rate}">${escapedText}</prosody></Say>`;
  }
  return `${open}${escapedText}</Say>`;
}

module.exports = {
  VOICES,
  neuralVoice,
  supportsProsodyRate,
  twilioSayOpen,
  twilioSayXml,
};
