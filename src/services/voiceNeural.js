/**
 * STEP 6 neural voice.
 * Each carrier uses its own best built-in natural voice.
 * Twilio is live now. Other carrier adapters pick these values in Step 11.
 */

const VOICES = {
  twilio: {
    carrier: "twilio",
    verb: "Say",
    voice: "Polly.Joanna-Neural",
    language: "en-US",
    tier: "neural",
  },
  telnyx: {
    carrier: "telnyx",
    verb: "Say",
    voice: "Polly.Joanna-Neural",
    language: "en-US",
    tier: "neural",
  },
  plivo: {
    carrier: "plivo",
    verb: "Speak",
    voice: "Polly.Joanna",
    language: "en-US",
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

function twilioSayOpen() {
  const chosen = VOICES.twilio;
  return `<Say language="${chosen.language}" voice="${chosen.voice}">`;
}

module.exports = {
  VOICES,
  neuralVoice,
  twilioSayOpen,
};
