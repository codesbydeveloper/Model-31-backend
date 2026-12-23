/**
 * Telnyx Voice adapter (TeXML, not Call Control JSON).
 * Passes language + neural/generative voice. No Brain rules live here.
 */
const {
  publicVoiceBase,
  xmlEscape,
  twimlDocument,
  readTwilioCall,
  buildSpeechHints,
} = require("./voiceTwilioAdapter");
const { carrierSayXml, isSpanishLang, speechLocale } = require("./voiceNeural");

function telnyxIncomingUrl() {
  return `${publicVoiceBase()}/telnyx/incoming`;
}

function telnyxTurnUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/telnyx/turn?callId=${id}`;
}

function telnyxStatusUrl() {
  return `${publicVoiceBase()}/telnyx/status`;
}

function telnyxDialResultUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/telnyx/dial-result?callId=${id}`;
}

function telnyxWhisperUrl(callId) {
  const id = encodeURIComponent(String(callId || "").trim());
  return `${publicVoiceBase()}/telnyx/whisper?callId=${id}`;
}

const { sanitizeVoiceOutput } = require("./brain/voicePromptLayer");

function sayXml(text, language = "en") {
  const spoken = sanitizeVoiceOutput(text);
  if (!spoken) return "";
  return carrierSayXml("telnyx", xmlEscape(spoken), language);
}

function actionToTexml(action, callId, { hints = "" } = {}) {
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
    const resultUrl = xmlEscape(telnyxDialResultUrl(callId));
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
    const resultUrl = xmlEscape(telnyxDialResultUrl(callId));
    const whisperUrl = xmlEscape(telnyxWhisperUrl(callId));
    const numbers = phones
      .map((phone) => `<Number url="${whisperUrl}" method="POST">${xmlEscape(phone)}</Number>`)
      .join("");
    return twimlDocument(
      `${sayXml(say, language)}<Dial timeout="${timeout}" action="${resultUrl}" method="POST">${numbers}</Dial>`
    );
  }
  const turnUrl = xmlEscape(telnyxTurnUrl(callId));
  const spokenHints = hints || buildSpeechHints([], { language });
  const hintAttr = spokenHints ? ` hints="${xmlEscape(spokenHints)}"` : "";
  const inputAttr = action?.acceptDigits ? "speech dtmf" : "speech";
  const digitsAttr = action?.acceptDigits ? ` numDigits="1"` : "";
  const langAttr = speechLocale("telnyx", language);
  return twimlDocument(
    `<Gather input="${inputAttr}"${digitsAttr} action="${turnUrl}" method="POST" language="${langAttr}" transcriptionEngine="Google" speechTimeout="2" timeout="6"${hintAttr}>` +
      `${sayXml(say || "Thanks for calling. How can I help you?", language)}` +
      `</Gather>` +
      `<Redirect method="POST">${turnUrl}</Redirect>`
  );
}

function readTelnyxCall(body = {}, query = {}) {
  return readTwilioCall(body, query);
}

module.exports = {
  telnyxIncomingUrl,
  telnyxTurnUrl,
  telnyxStatusUrl,
  telnyxDialResultUrl,
  telnyxWhisperUrl,
  sayXml,
  actionToTexml,
  readTelnyxCall,
  twimlDocument,
};
