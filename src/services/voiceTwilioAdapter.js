/**
 * STEP 4 Twilio Voice adapter.
 * Turns engine actions into TwiML. No Brain rules live here.
 * STEP 6: every spoken line uses Twilio's neural voice.
 */
const { spokenLineXml, neuralVoice, isSpanishLang } = require("./voiceNeural");

function publicVoiceBase() {
  const fromEnv = String(process.env.VOICE_PUBLIC_WEBHOOK_URL || "").trim();
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  const sms = process.env.SMS_PUBLIC_WEBHOOK_URL || "https://model31.raomtech.com/webhook/sms";
  return String(sms).replace(/\/webhook\/sms\/?$/i, "") + "/webhook/voice";
}

function twilioIncomingUrl() {
  return `${publicVoiceBase()}/twilio/incoming`;
}

function twilioTurnUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/twilio/turn?callId=${id}`;
}

function twilioStatusUrl() {
  return `${publicVoiceBase()}/twilio/status`;
}

function twilioDialResultUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/twilio/dial-result?callId=${id}`;
}

function twilioWhisperUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/twilio/whisper?callId=${id}`;
}

function twilioRecordingUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/twilio/recording?callId=${id}`;
}

function startRecordingXml(callId) {
  const callback = xmlEscape(twilioRecordingUrl(callId));
  return `<Start><Recording recordingStatusCallback="${callback}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed" /></Start>`;
}

function withRecording(twiml, callId) {
  const xml = String(twiml || "");
  if (!callId || xml.includes("<Recording ")) return xml;
  return xml.replace("<Response>", `<Response>${startRecordingXml(callId)}`);
}

function xmlEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const { sanitizeVoiceOutput } = require("./brain/voicePromptLayer");

function sayXml(text, language = "en") {
  const spoken = sanitizeVoiceOutput(text);
  if (!spoken) return "";
  return spokenLineXml("twilio", spoken, language, xmlEscape);
}

function twimlDocument(inner) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${inner || ""}</Response>`;
}

const CONFIRM_HINTS = [
  "yes", "yeah", "yep", "yup", "you bet", "you betcha", "sure", "sure is",
  "sure thing", "for sure", "correct", "that's right", "uh-huh", "mm-hmm",
  "you got it", "sounds good", "works for me", "go ahead", "no problem",
  "no", "nope", "nah", "wrong", "different number", "actually",
];

const SPANISH_CUBAN_HINTS = [
  "español", "espanol", "hola", "buenas", "por favor",
  "guagua", "guaguas", "troca", "trocas", "camioneta", "carro", "carros",
  "dale", "letra", "letras", "enganche", "mensualidad", "financiamiento",
  "millaje", "millas", "cita", "claro", "bueno", "perfecto",
  "cómo no", "de una", "exacto", "asere", "chévere",
  "busco", "quiero", "tienen", "precio", "disponible",
];

const BASE_CAR_HINTS = [
  "Honda", "Toyota", "Ford", "Chevrolet", "Chevy", "Nissan", "BMW", "Mercedes",
  "Hyundai", "Kia", "Jeep", "Ram", "Subaru", "Mazda", "Volkswagen", "GMC",
  "Dodge", "Lexus", "Audi", "Tesla", "Acura", "Buick", "Cadillac", "Chrysler", "Volvo",
];

const LANGUAGE_SWITCH_HINTS = ["English", "inglés", "ingles", "Spanish", "español", "espanol"];

function buildSpeechHints(dealerVehicles = [], { language = "en" } = {}) {
  const seen = new Set();
  const list = [];
  const add = (word) => {
    const clean = String(word || "").replace(/[,<>"]/g, " ").replace(/\s+/g, " ").trim();
    if (!clean || clean.length < 2) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(clean);
  };
  LANGUAGE_SWITCH_HINTS.forEach(add);
  if (isSpanishLang(language)) {
    SPANISH_CUBAN_HINTS.forEach(add);
    CONFIRM_HINTS.forEach(add);
  } else {
    CONFIRM_HINTS.forEach(add);
    SPANISH_CUBAN_HINTS.forEach(add);
  }
  BASE_CAR_HINTS.forEach(add);
  for (const row of dealerVehicles) {
    add(row?.make);
    add(row?.model);
  }
  let out = "";
  for (const item of list) {
    const next = out ? `${out}, ${item}` : item;
    if (next.length > 850) break;
    out = next;
  }
  return out;
}

function actionToTwiml(action, callId, { hints = "" } = {}) {
  const say = String(action?.say || "").trim();
  const language = isSpanishLang(action?.language) ? "es" : "en";
  if (action?.action === "hangup") {
    return twimlDocument(`${sayXml(say, language)}<Hangup/>`);
  }
  if (action?.action === "staff_ring") {
    const phones = Array.isArray(action.dialPhones) ? action.dialPhones.filter(Boolean) : [];
    if (!phones.length) {
      return twimlDocument(`${sayXml(say || "Thanks for calling. Goodbye.", language)}<Hangup/>`);
    }
    const timeout = Number(action.timeoutSeconds) > 0 ? Number(action.timeoutSeconds) : 25;
    const resultUrl = xmlEscape(twilioDialResultUrl(callId));
    const numbers = phones.map((phone) => `<Number>${xmlEscape(phone)}</Number>`).join("");
    return twimlDocument(
      `<Dial timeout="${timeout}" action="${resultUrl}" method="POST">${numbers}</Dial>`
    );
  }
  if (action?.action === "transfer") {
    const phones = Array.isArray(action.dialPhones) ? action.dialPhones.filter(Boolean) : [];
    if (!phones.length) {
      return twimlDocument(`${sayXml(say || "Thanks for calling. Goodbye.", language)}<Hangup/>`);
    }
    const timeout = Number(action.timeoutSeconds) > 0 ? Number(action.timeoutSeconds) : 15;
    const resultUrl = xmlEscape(twilioDialResultUrl(callId));
    const whisperUrl = xmlEscape(twilioWhisperUrl(callId));
    const numbers = phones
      .map((phone) => `<Number url="${whisperUrl}" method="POST">${xmlEscape(phone)}</Number>`)
      .join("");
    return twimlDocument(
      `${sayXml(say, language)}<Dial timeout="${timeout}" action="${resultUrl}" method="POST">${numbers}</Dial>`
    );
  }
  const turnUrl = xmlEscape(twilioTurnUrl(callId));
  const spokenHints = hints || buildSpeechHints([], { language });
  const hintAttr = spokenHints ? ` hints="${xmlEscape(spokenHints)}"` : "";
  const inputAttr = action?.acceptDigits ? "speech dtmf" : "speech";
  const digitsAttr = action?.acceptDigits ? ` numDigits="1"` : "";
  const langAttr = language === "es" ? "es-US" : "en-US";
  return twimlDocument(
    `<Gather input="${inputAttr}"${digitsAttr} action="${turnUrl}" method="POST" speechModel="phone_call" enhanced="true" speechTimeout="auto" timeout="6" language="${langAttr}" actionOnEmptyResult="true"${hintAttr}>` +
      `${sayXml(say || "Thanks for calling. How can I help you?", language)}` +
      `</Gather>`
  );
}

function readTwilioCall(body = {}, query = {}) {
  return {
    callId: String(query.callId || body.callId || body.CallSid || "").trim(),
    from: String(body.From || body.from || "").trim(),
    to: String(body.To || body.to || "").trim(),
    speech: String(body.SpeechResult || body.speechResult || body.Digits || "").trim(),
    digits: String(body.Digits || body.digits || "").trim(),
    direction: String(body.Direction || body.direction || "").trim().toLowerCase(),
    callStatus: String(body.CallStatus || body.callStatus || "").trim().toLowerCase(),
    dialStatus: String(body.DialCallStatus || body.dialCallStatus || "").trim().toLowerCase(),
    durationSeconds: Number(body.CallDuration || body.Duration || body.DialCallDuration || body.RecordingDuration || 0) || 0,
    recordingUrl: String(body.RecordingUrl || body.recordingUrl || "").trim(),
    recordingStatus: String(body.RecordingStatus || body.recordingStatus || "").trim().toLowerCase(),
  };
}

module.exports = {
  publicVoiceBase,
  twilioIncomingUrl,
  twilioTurnUrl,
  twilioStatusUrl,
  twilioDialResultUrl,
  twilioWhisperUrl,
  twilioRecordingUrl,
  startRecordingXml,
  withRecording,
  xmlEscape,
  sayXml,
  buildSpeechHints,
  actionToTwiml,
  neuralVoice,
  readTwilioCall,
  twimlDocument,
};
