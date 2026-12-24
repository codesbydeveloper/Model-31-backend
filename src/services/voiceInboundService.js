/**
 * Voice webhooks: Twilio, Telnyx TeXML, Plivo.
 * Bandwidth / Sinch stay closed until the client accepts the Spanish-speech report.
 */
const crypto = require("crypto");
const pool = require("../config/database");
const { decryptToken } = require("../utils/tokenCrypto");
const { normalizePhone, phoneField } = require("../utils/smsPhone");
const { startCall, handleTurn, handleDialResult, whisperForCall } = require("./voiceEngine");
const { finalizeVoiceCall, saveRecordingUrl } = require("./voiceCallClose");
const {
  twilioIncomingUrl,
  twilioTurnUrl,
  twilioStatusUrl,
  twilioDialResultUrl,
  twilioWhisperUrl,
  twilioRecordingUrl,
  buildSpeechHints,
  actionToTwiml,
  withRecording,
  readTwilioCall,
  twimlDocument,
  sayXml,
} = require("./voiceTwilioAdapter");
const {
  telnyxIncomingUrl,
  telnyxTurnUrl,
  telnyxStatusUrl,
  telnyxDialResultUrl,
  telnyxWhisperUrl,
  actionToTexml,
  readTelnyxCall,
  sayXml: telnyxSayXml,
} = require("./voiceTelnyxAdapter");
const {
  plivoIncomingUrl,
  plivoTurnUrl,
  plivoStatusUrl,
  plivoDialResultUrl,
  plivoWhisperUrl,
  actionToPlivoXml,
  readPlivoCall,
  speakXml,
} = require("./voicePlivoAdapter");

const XML = "text/xml";
const publicKeyCache = new Map();

function xmlResult(status, body) {
  return { status, type: XML, body };
}

function textResult(status, body) {
  return { status, type: "text/plain", body };
}

function unsignedWebhookAllowed() {
  return String(process.env.NODE_ENV || "").toLowerCase() !== "production";
}

function signatureMatches(url, params, token, signature) {
  const signed = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + String(params[key] ?? ""), url);
  const expected = crypto.createHmac("sha1", token).update(signed, "utf8").digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function twilioSignatureValid(req, token, extraUrls = []) {
  const signature = req.get("X-Twilio-Signature") || "";
  if (!signature) return null;
  const params = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  return requestUrls(req, extraUrls).some((url) => signatureMatches(url, params, token, signature));
}

function carrierName(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

async function findDealerByPhone(phone) {
  const number = normalizePhone(phone) || String(phone || "").trim();
  if (!number) return null;
  const [rows] = await pool.query(
    `SELECT id, name, sms_provider, sms_auth_token, sms_phone_number, sms_status
     FROM dealerships
     WHERE sms_phone_number = ?
       AND archived_at IS NULL
     LIMIT 1`,
    [number]
  );
  return rows[0] || null;
}

async function findDealerByCall(callId) {
  if (!callId) return null;
  const [rows] = await pool.query(
    `SELECT d.id, d.name, d.sms_provider, d.sms_auth_token, d.sms_phone_number, d.sms_status, v.lead_id, v.status
     FROM voice_calls v
     JOIN dealerships d ON d.id = v.dealership_id
     WHERE v.id = ?
     LIMIT 1`,
    [callId]
  );
  return rows[0] || null;
}

async function dealerAuthToken(dealer) {
  try {
    return decryptToken(dealer.sms_auth_token);
  } catch (err) {
    console.error(`[VOICE] Dealership ${dealer.id} token could not be decrypted.`);
    return "";
  }
}

function requestUrls(req, extraUrls = []) {
  const forwarded = String(req.get("x-forwarded-proto") || "")
    .split(",")[0]
    .trim();
  const proto = forwarded || req.protocol || "https";
  const host = String(req.get("x-forwarded-host") || req.get("host") || "")
    .split(",")[0]
    .trim();
  const requestUrl = `${proto}://${host}${req.originalUrl}`;
  const httpsUrl = requestUrl.replace(/^http:\/\//i, "https://");
  return [...extraUrls, httpsUrl, requestUrl].filter(Boolean);
}

async function requireTwilioSignature(req, dealer, extraUrls) {
  const authToken = await dealerAuthToken(dealer);
  if (!authToken) {
    if (unsignedWebhookAllowed()) return null;
    return textResult(500, "Voice secret could not be read");
  }
  const signatureOk = twilioSignatureValid(req, authToken, extraUrls);
  if (signatureOk === false) return textResult(403, "Invalid Twilio signature");
  if (signatureOk === null && !unsignedWebhookAllowed()) {
    return textResult(403, "Twilio signature is required");
  }
  return null;
}

function dealerCarrier(dealer) {
  return String(dealer?.sms_provider || "")
    .trim()
    .toLowerCase();
}

function dealerVoiceReady(dealer, carrier) {
  if (!dealer) return false;
  if (String(dealer.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED") return false;
  const provider = dealerCarrier(dealer);
  if (carrier === "twilio") return provider === "twilio";
  if (carrier === "telnyx") return provider === "telnyx";
  if (carrier === "plivo") return provider === "plivo";
  return false;
}

function dealerCallReady(dealer) {
  if (!dealer) return false;
  return String(dealer.sms_status || "CONNECTED").toUpperCase() !== "DISCONNECTED";
}

function voiceCarrierReady(carrier) {
  return carrier === "twilio" || carrier === "telnyx" || carrier === "plivo";
}

function readCarrierCall(carrier, body, query) {
  if (carrier === "plivo") return readPlivoCall(body, query);
  return carrier === "telnyx" ? readTelnyxCall(body, query) : readTwilioCall(body, query);
}

function actionToCarrierXml(carrier, action, callId, extras = {}) {
  if (carrier === "plivo") return actionToPlivoXml(action, callId, extras);
  return carrier === "telnyx" ? actionToTexml(action, callId, extras) : actionToTwiml(action, callId, extras);
}

function carrierUrls(carrier, callId) {
  if (carrier === "plivo") {
    return {
      incoming: plivoIncomingUrl(),
      turn: plivoTurnUrl(callId),
      status: plivoStatusUrl(),
      whisper: plivoWhisperUrl(callId),
      dialResult: plivoDialResultUrl(callId),
    };
  }
  if (carrier === "telnyx") {
    return {
      incoming: telnyxIncomingUrl(),
      turn: telnyxTurnUrl(callId),
      status: telnyxStatusUrl(),
      whisper: telnyxWhisperUrl(callId),
      dialResult: telnyxDialResultUrl(callId),
    };
  }
  return {
    incoming: twilioIncomingUrl(),
    turn: twilioTurnUrl(callId),
    status: twilioStatusUrl(),
    whisper: twilioWhisperUrl(callId),
    dialResult: twilioDialResultUrl(callId),
    recording: twilioRecordingUrl(callId),
  };
}

function wrapCarrierXml(carrier, xml, callId) {
  if (carrier === "twilio") return withRecording(xml, callId);
  return xml;
}

function whisperXml(carrier, text) {
  if (carrier === "plivo") return twimlDocument(speakXml(text, "en"));
  if (carrier === "telnyx") return twimlDocument(telnyxSayXml(text, "en"));
  return twimlDocument(sayXml(text, "en"));
}

async function telnyxPublicKey(dealer, authToken) {
  const fromEnv = String(process.env.TELNYX_PUBLIC_KEY || "").trim();
  if (fromEnv) return fromEnv;
  const cached = publicKeyCache.get(dealer.id);
  if (cached && cached.expires > Date.now()) return cached.key;
  try {
    const response = await fetch("https://api.telnyx.com/v2/public_key", {
      headers: { Authorization: `Bearer ${authToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => ({}));
    const key = String(data?.data?.public || data?.public || "").trim();
    if (response.ok && key) {
      publicKeyCache.set(dealer.id, { key, expires: Date.now() + 60 * 60 * 1000 });
      return key;
    }
  } catch (err) {
    console.error(`[VOICE] Telnyx public key lookup failed for ${dealer.id}:`, err.message);
  }
  return "";
}

function telnyxSignatureValid(req, publicKeyB64) {
  const signature = req.get("telnyx-signature-ed25519") || req.get("Telnyx-Signature-Ed25519") || "";
  const timestamp = req.get("telnyx-timestamp") || req.get("Telnyx-Timestamp") || "";
  if (!signature || !timestamp) return null;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const rawKey = Buffer.from(String(publicKeyB64 || ""), "base64");
  if (rawKey.length !== 32) return false;
  const rawBody = req.rawBody ? Buffer.from(req.rawBody) : Buffer.alloc(0);
  const signed = Buffer.concat([Buffer.from(`${timestamp}|`, "utf8"), rawBody]);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawKey]);
  try {
    const key = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
    return crypto.verify(null, signed, key, Buffer.from(signature, "base64"));
  } catch (err) {
    console.error("[VOICE] Telnyx signature check failed:", err.message);
    return false;
  }
}

async function requireTelnyxSignature(req, dealer) {
  const authToken = await dealerAuthToken(dealer);
  if (!authToken) return textResult(500, "Voice secret could not be read");
  const signature = req.get("telnyx-signature-ed25519") || req.get("Telnyx-Signature-Ed25519") || "";
  if (!signature) {
    if (!unsignedWebhookAllowed()) return textResult(403, "Telnyx signature is required");
    console.log("[VOICE] No Telnyx signature on this request.");
    return null;
  }
  const publicKey = await telnyxPublicKey(dealer, authToken);
  if (!publicKey) return textResult(403, "Telnyx public key could not be read");
  if (!telnyxSignatureValid(req, publicKey)) return textResult(403, "Invalid Telnyx signature");
  return null;
}

function plivoSignedBase(url, method, params) {
  if (String(method || "").toUpperCase() === "GET") return url;
  const joined = Object.keys(params || {})
    .sort()
    .map((key) => `${key}${String(params[key] ?? "")}`)
    .join("");
  return `${url}${joined}`;
}

function plivoSignatureMatches(url, method, params, token, nonce, signatureHeader) {
  const expected = crypto
    .createHmac("sha256", token)
    .update(`${plivoSignedBase(url, method, params)}.${nonce}`, "utf8")
    .digest("base64");
  return String(signatureHeader || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .some((item) => {
      const a = Buffer.from(expected);
      const b = Buffer.from(item);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    });
}

async function requirePlivoSignature(req, dealer, extraUrls) {
  const authToken = await dealerAuthToken(dealer);
  if (!authToken) return textResult(500, "Voice secret could not be read");
  const signature =
    req.get("X-Plivo-Signature-V3") || req.get("X-Plivo-Signature-Ma-V3") || "";
  const nonce = req.get("X-Plivo-Signature-V3-Nonce") || "";
  if (!signature || !nonce) {
    if (!unsignedWebhookAllowed()) return textResult(403, "Plivo signature is required");
    console.log("[VOICE] No Plivo signature on this request.");
    return null;
  }
  const params = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const ok = requestUrls(req, extraUrls).some((url) =>
    plivoSignatureMatches(url, req.method, params, authToken, nonce, signature)
  );
  if (!ok) return textResult(403, "Invalid Plivo signature");
  return null;
}

async function requireCarrierSignature(req, dealer, carrier, extraUrls) {
  if (carrier === "telnyx") return requireTelnyxSignature(req, dealer);
  if (carrier === "plivo") return requirePlivoSignature(req, dealer, extraUrls);
  return requireTwilioSignature(req, dealer, extraUrls);
}

const dealerHintVehiclesCache = new Map();

async function loadDealerHintVehicles(dealershipId) {
  if (!dealershipId) return [];
  const key = String(dealershipId);
  if (dealerHintVehiclesCache.has(key)) return dealerHintVehiclesCache.get(key);
  try {
    const [rows] = await pool.query(
      `SELECT DISTINCT make, model, trim
       FROM merchandising_vehicles
       WHERE dealership_id = ? AND status = 'LIVE'
       LIMIT 100`,
      [dealershipId]
    );
    dealerHintVehiclesCache.set(key, rows || []);
    return rows || [];
  } catch (err) {
    console.error("[VOICE] speech hints load failed:", err.message);
    return [];
  }
}

function hintsForAction(vehicles, action) {
  const base = buildSpeechHints(vehicles, { language: action?.language || "en" });
  const { DEFAULT_CARRIER_HINTS } = require("./brain/voiceSelfImprover");
  const seen = new Set(base.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const extra = [];
  for (const v of vehicles || []) {
    const trim = String(v?.trim || "").trim();
    if (trim && !seen.has(trim.toLowerCase())) {
      seen.add(trim.toLowerCase());
      extra.push(trim);
    }
  }
  for (const h of DEFAULT_CARRIER_HINTS) {
    if (!seen.has(h.toLowerCase())) {
      seen.add(h.toLowerCase());
      extra.push(h);
    }
  }
  return [base, ...extra].filter(Boolean).join(", ");
}

async function handleIncoming(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readCarrierCall(carrier, req.body, req.query);
  const to = phoneField(inbound.to) || normalizePhone(inbound.to);
  const from = phoneField(inbound.from) || normalizePhone(inbound.from);
  if (!inbound.callId || !to) {
    return textResult(400, "Missing CallSid or To");
  }

  const dealer = await findDealerByPhone(to);
  if (!dealerVoiceReady(dealer, carrier)) {
    return xmlResult(
      200,
      actionToCarrierXml(
        carrier,
        { action: "hangup", say: "This dealership line is not available. Goodbye." },
        inbound.callId
      )
    );
  }

  const denied = await requireCarrierSignature(req, dealer, carrier, [
    carrierUrls(carrier, inbound.callId).incoming,
  ]);
  if (denied) return denied;

  const [action, vehicles] = await Promise.all([
    startCall({
      callId: inbound.callId,
      dealershipId: dealer.id,
      from,
      to,
      carrier,
    }),
    loadDealerHintVehicles(dealer.id),
  ]);
  const hints = hintsForAction(vehicles, action);
  console.log(`[VOICE] ${carrier} call ${inbound.callId} answered for ${dealer.id}: ${action.action}.`);
  return xmlResult(
    200,
    wrapCarrierXml(carrier, actionToCarrierXml(carrier, action, inbound.callId, { hints }), inbound.callId)
  );
}

async function handleTurnWebhook(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readCarrierCall(carrier, req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (!dealerCallReady(dealer)) {
    return xmlResult(
      200,
      actionToCarrierXml(
        carrier,
        { action: "hangup", say: "This call is no longer active. Goodbye." },
        inbound.callId
      )
    );
  }

  const denied = await requireCarrierSignature(req, dealer, carrier, [
    carrierUrls(carrier, inbound.callId).turn,
    carrierUrls(carrier, req.query?.callId || inbound.callId).turn,
  ]);
  if (denied) return denied;

  const [action, vehicles] = await Promise.all([
    handleTurn(inbound.callId, inbound.speech, { digits: inbound.digits }),
    loadDealerHintVehicles(dealer.id),
  ]);
  const hints = hintsForAction(vehicles, action);
  return xmlResult(200, actionToCarrierXml(carrier, action, inbound.callId, { hints }));
}

async function handleDialResultWebhook(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readCarrierCall(carrier, req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (!dealerCallReady(dealer)) {
    return xmlResult(
      200,
      actionToCarrierXml(
        carrier,
        { action: "hangup", say: "This call is no longer active. Goodbye." },
        inbound.callId
      )
    );
  }

  const denied = await requireCarrierSignature(req, dealer, carrier, [
    carrierUrls(carrier, inbound.callId).dialResult,
  ]);
  if (denied) return denied;

  const [action, vehicles] = await Promise.all([
    handleDialResult(inbound.callId, inbound.dialStatus || inbound.callStatus),
    loadDealerHintVehicles(dealer.id),
  ]);
  const hints = hintsForAction(vehicles, action);
  return xmlResult(200, actionToCarrierXml(carrier, action, inbound.callId, { hints }));
}

async function handleWhisper(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readCarrierCall(carrier, req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (!dealerCallReady(dealer)) {
    return xmlResult(200, whisperXml(carrier, "Connecting now."));
  }

  const denied = await requireCarrierSignature(req, dealer, carrier, [
    carrierUrls(carrier, inbound.callId).whisper,
    carrierUrls(carrier, req.query?.callId || inbound.callId).whisper,
  ]);
  if (denied) return denied;

  const whisper = await whisperForCall(inbound.callId);
  return xmlResult(200, whisperXml(carrier, whisper));
}

async function handleStatus(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }
  const inbound = readCarrierCall(carrier, req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");
  const dealer =
    (await findDealerByCall(inbound.callId)) ||
    (await findDealerByPhone(phoneField(inbound.to) || inbound.to));
  if (dealer) {
    const denied = await requireCarrierSignature(req, dealer, carrier, [
      carrierUrls(carrier, inbound.callId).status,
    ]);
    if (denied) return denied;
  }
  if (inbound.recordingUrl) {
    await saveRecordingUrl(inbound.callId, inbound.recordingUrl);
  }
  const ended = ["completed", "busy", "failed", "no-answer", "canceled"].includes(inbound.callStatus);
  if (ended) {
    await finalizeVoiceCall(inbound.callId, {
      status: inbound.callStatus === "completed" ? "completed" : inbound.callStatus,
      durationSeconds: inbound.durationSeconds || undefined,
      recordingUrl: inbound.recordingUrl || undefined,
    });
  }
  return xmlResult(200, twimlDocument(""));
}

async function handleRecording(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }
  const inbound = readCarrierCall(carrier, req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (dealer) {
    const denied = await requireCarrierSignature(req, dealer, carrier, [
      carrierUrls(carrier, inbound.callId).recording || carrierUrls(carrier, inbound.callId).status,
      carrierUrls(carrier, req.query?.callId || inbound.callId).recording ||
        carrierUrls(carrier, req.query?.callId || inbound.callId).status,
    ]);
    if (denied) return denied;
  }

  const ready =
    !inbound.recordingStatus ||
    inbound.recordingStatus === "completed" ||
    Boolean(inbound.recordingUrl);
  if (ready && inbound.recordingUrl) {
    await saveRecordingUrl(inbound.callId, inbound.recordingUrl);
    await finalizeVoiceCall(inbound.callId, { recordingUrl: inbound.recordingUrl });
  }
  return xmlResult(200, twimlDocument(""));
}

module.exports = {
  handleIncoming,
  handleTurnWebhook,
  handleDialResultWebhook,
  handleWhisper,
  handleStatus,
  handleRecording,
};
