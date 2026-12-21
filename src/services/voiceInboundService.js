/**
 * STEP 4 Twilio Voice webhooks.
 * Other carriers stay closed until Step 11.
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

const XML = "text/xml";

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
  const forwarded = String(req.get("x-forwarded-proto") || "")
    .split(",")[0]
    .trim();
  const proto = forwarded || req.protocol || "https";
  const host = String(req.get("x-forwarded-host") || req.get("host") || "")
    .split(",")[0]
    .trim();
  const requestUrl = `${proto}://${host}${req.originalUrl}`;
  const httpsUrl = requestUrl.replace(/^http:\/\//i, "https://");
  const urls = [...extraUrls, httpsUrl, requestUrl].filter(Boolean);
  return urls.some((url) => signatureMatches(url, params, token, signature));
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

function dealerVoiceReady(dealer) {
  if (!dealer) return false;
  if (String(dealer.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED") return false;
  return String(dealer.sms_provider || "").trim().toLowerCase() === "twilio";
}

function dealerCallReady(dealer) {
  if (!dealer) return false;
  return String(dealer.sms_status || "CONNECTED").toUpperCase() !== "DISCONNECTED";
}

function voiceCarrierReady(carrier) {
  return carrier === "twilio";
}

async function loadDealerSpeechHints(dealershipId) {
  if (!dealershipId) return buildSpeechHints([]);
  try {
    const [rows] = await pool.query(
      `SELECT DISTINCT make, model
       FROM merchandising_vehicles
       WHERE dealership_id = ? AND status = 'LIVE'
       LIMIT 100`,
      [dealershipId]
    );
    return buildSpeechHints(rows);
  } catch (err) {
    console.error("[VOICE] speech hints load failed:", err.message);
    return buildSpeechHints([]);
  }
}

async function handleIncoming(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readTwilioCall(req.body, req.query);
  const to = phoneField(inbound.to) || normalizePhone(inbound.to);
  const from = phoneField(inbound.from) || normalizePhone(inbound.from);
  if (!inbound.callId || !to) {
    return textResult(400, "Missing CallSid or To");
  }

  const dealer = await findDealerByPhone(to);
  if (!dealerVoiceReady(dealer)) {
    return xmlResult(
      200,
      actionToTwiml(
        { action: "hangup", say: "This dealership line is not available. Goodbye." },
        inbound.callId
      )
    );
  }

  const denied = await requireTwilioSignature(req, dealer, [twilioIncomingUrl()]);
  if (denied) return denied;

  const [action, hints] = await Promise.all([
    startCall({
      callId: inbound.callId,
      dealershipId: dealer.id,
      from,
      to,
      carrier,
    }),
    loadDealerSpeechHints(dealer.id),
  ]);
  console.log(`[VOICE] Twilio call ${inbound.callId} answered for ${dealer.id}: ${action.action}.`);
  return xmlResult(
    200,
    withRecording(actionToTwiml(action, inbound.callId, { hints }), inbound.callId)
  );
}

async function handleTurnWebhook(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readTwilioCall(req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (!dealerCallReady(dealer)) {
    return xmlResult(
      200,
      actionToTwiml({ action: "hangup", say: "This call is no longer active. Goodbye." }, inbound.callId)
    );
  }

  const denied = await requireTwilioSignature(req, dealer, [
    twilioTurnUrl(inbound.callId),
    twilioTurnUrl(req.query?.callId || inbound.callId),
  ]);
  if (denied) return denied;

  const [action, hints] = await Promise.all([
    handleTurn(inbound.callId, inbound.speech),
    loadDealerSpeechHints(dealer.id),
  ]);
  return xmlResult(200, actionToTwiml(action, inbound.callId, { hints }));
}

async function handleDialResultWebhook(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readTwilioCall(req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (!dealerCallReady(dealer)) {
    return xmlResult(
      200,
      actionToTwiml({ action: "hangup", say: "This call is no longer active. Goodbye." }, inbound.callId)
    );
  }

  const denied = await requireTwilioSignature(req, dealer, [twilioDialResultUrl(inbound.callId)]);
  if (denied) return denied;

  const [action, hints] = await Promise.all([
    handleDialResult(inbound.callId, inbound.dialStatus || inbound.callStatus),
    loadDealerSpeechHints(dealer.id),
  ]);
  return xmlResult(200, actionToTwiml(action, inbound.callId, { hints }));
}

async function handleWhisper(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }

  const inbound = readTwilioCall(req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (!dealerCallReady(dealer)) {
    return xmlResult(200, twimlDocument(sayXml("Connecting now.")));
  }

  const denied = await requireTwilioSignature(req, dealer, [
    twilioWhisperUrl(inbound.callId),
    twilioWhisperUrl(req.query?.callId || inbound.callId),
  ]);
  if (denied) return denied;

  const whisper = await whisperForCall(inbound.callId);
  return xmlResult(200, twimlDocument(sayXml(whisper)));
}

async function handleStatus(req) {
  const carrier = carrierName(req.params?.carrier);
  if (!voiceCarrierReady(carrier)) {
    return textResult(501, "This voice company is not ready yet");
  }
  const inbound = readTwilioCall(req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");
  const dealer =
    (await findDealerByCall(inbound.callId)) ||
    (await findDealerByPhone(phoneField(inbound.to) || inbound.to));
  if (dealer) {
    const denied = await requireTwilioSignature(req, dealer, [twilioStatusUrl()]);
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
  const inbound = readTwilioCall(req.body, req.query);
  if (!inbound.callId) return textResult(400, "Missing CallSid");

  const dealer = await findDealerByCall(inbound.callId);
  if (dealer) {
    const denied = await requireTwilioSignature(req, dealer, [
      twilioRecordingUrl(inbound.callId),
      twilioRecordingUrl(req.query?.callId || inbound.callId),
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
