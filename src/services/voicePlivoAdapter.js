/**
 * Plivo Voice adapter.
 * Turns engine actions into Plivo XML. Passes language + neural voice.
 */
const { publicVoiceBase, xmlEscape, twimlDocument, buildSpeechHints } = require("./voiceTwilioAdapter");
const { spokenLineXml, isSpanishLang, speechLocale } = require("./voiceNeural");

function plivoIncomingUrl() {
  return `${publicVoiceBase()}/plivo/incoming`;
}

function plivoStatusUrl() {
  return `${publicVoiceBase()}/plivo/status`;
}

function plivoTurnUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/plivo/turn?callId=${id}`;
}

function plivoWhisperUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/plivo/whisper?callId=${id}`;
}

function plivoDialResultUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/plivo/dial-result?callId=${id}`;
}

const { sanitizeVoiceOutput } = require("./brain/voicePromptLayer");

function speakXml(text, language = "en") {
  const spoken = sanitizeVoiceOutput(text);
  if (!spoken) return "";
  return spokenLineXml("plivo", spoken, language, xmlEscape);
}

function mapPlivoStatus(value) {
  const status = String(value || "")
    .trim()
    .toLowerCase();
  if (status === "timeout" || status === "no-answer") return "no-answer";
  if (status === "cancel" || status === "canceled") return "canceled";
  return status;
}

function actionToPlivoXml(action, callId, { hints = "" } = {}) {
  const given = String(action?.say || "").trim();
  const language = isSpanishLang(action?.language) ? "es" : "en";
  if (action?.action === "hangup") {
    // An empty goodbye hangs up silently, same as Twilio and Telnyx.
    return twimlDocument(`${given ? speakXml(given, language) : ""}<Hangup/>`);
  }
  const say = given || "Thanks for calling. Goodbye.";
  if (action?.action === "staff_ring") {
    const phones = Array.isArray(action.dialPhones) ? action.dialPhones.filter(Boolean) : [];
    if (!phones.length) {
      return twimlDocument(`${speakXml(say, language)}<Hangup/>`);
    }
    const timeout = Number(action.timeoutSeconds) > 0 ? Number(action.timeoutSeconds) : 25;
    const resultUrl = xmlEscape(plivoDialResultUrl(callId));
    const numbers = phones.map((phone) => `<Number>${xmlEscape(phone)}</Number>`).join("");
    const leadIn = action.say ? speakXml(action.say, language) : "";
    return twimlDocument(
      `${leadIn}<Dial timeout="${timeout}" action="${resultUrl}" method="POST" redirect="true">${numbers}</Dial>`
    );
  }
  if (action?.action === "transfer") {
    const phones = Array.isArray(action.dialPhones) ? action.dialPhones.filter(Boolean) : [];
    if (!phones.length) {
      return twimlDocument(`${speakXml(say, language)}<Hangup/>`);
    }
    const timeout = Number(action.timeoutSeconds) > 0 ? Number(action.timeoutSeconds) : 15;
    const whisperUrl = xmlEscape(plivoWhisperUrl(callId));
    const resultUrl = xmlEscape(plivoDialResultUrl(callId));
    const numbers = phones.map((phone) => `<Number>${xmlEscape(phone)}</Number>`).join("");
    return twimlDocument(
      `${speakXml(say, language)}<Dial timeout="${timeout}" action="${resultUrl}" method="POST" redirect="true" confirmSound="${whisperUrl}">${numbers}</Dial>`
    );
  }
  const turnUrl = xmlEscape(plivoTurnUrl(callId));
  const spokenHints = hints || buildSpeechHints([], { language });
  const hintAttr = spokenHints ? ` hints="${xmlEscape(spokenHints)}"` : "";
  const inputType = action?.acceptDigits ? "dtmf speech" : "speech";
  const digitsAttr = action?.acceptDigits ? ` numDigits="1"` : "";
  const langAttr = speechLocale("plivo", language);
  return twimlDocument(
    `<GetInput action="${turnUrl}" method="POST" inputType="${inputType}"${digitsAttr} language="${langAttr}" speechModel="phone_call" speechEndTimeout="auto" startInputTimeout="6" executionTimeout="15" redirect="true"${hintAttr}>` +
      `${speakXml(say, language)}` +
      `</GetInput>` +
      `<Redirect method="POST">${turnUrl}</Redirect>`
  );
}

function readPlivoCall(body = {}, query = {}) {
  const callId = String(
    query.callId || body.callId || body.CallUUID || body.CallUuid || body.callUUID || ""
  ).trim();
  return {
    callId,
    from: String(body.From || body.from || "").trim(),
    to: String(body.To || body.to || "").trim(),
    speech: String(body.Speech || body.speech || body.Digits || body.digits || "").trim(),
    digits: String(body.Digits || body.digits || "").trim(),
    direction: String(body.Direction || body.direction || "").trim().toLowerCase(),
    callStatus: mapPlivoStatus(body.CallStatus || body.callStatus || body.Event),
    dialStatus: mapPlivoStatus(body.DialStatus || body.dialStatus),
    durationSeconds:
      Number(body.Duration || body.BillDuration || body.CallDuration || body.duration || 0) || 0,
    recordingUrl: String(body.RecordUrl || body.RecordingUrl || body.recordingUrl || "").trim(),
    recordingStatus: String(body.RecordingStatus || body.recordingStatus || "").trim().toLowerCase(),
  };
}

module.exports = {
  plivoIncomingUrl,
  plivoStatusUrl,
  plivoTurnUrl,
  plivoWhisperUrl,
  plivoDialResultUrl,
  actionToPlivoXml,
  readPlivoCall,
  speakXml,
};
