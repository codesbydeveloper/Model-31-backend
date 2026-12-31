const PROVIDERS = ["Twilio", "Telnyx", "Plivo", "Sinch", "Bandwidth"];

const { twilioIncomingUrl, twilioStatusUrl, publicVoiceBase } = require("./voiceTwilioAdapter");
const { telnyxIncomingUrl, telnyxStatusUrl } = require("./voiceTelnyxAdapter");
const { plivoIncomingUrl, plivoStatusUrl } = require("./voicePlivoAdapter");

function publicWebhookUrl() {
  return process.env.SMS_PUBLIC_WEBHOOK_URL || "https://model31.raomtech.com/webhook/sms";
}

function canonicalProvider(value) {
  const raw = String(value || "").trim().toLowerCase();
  return PROVIDERS.find((item) => item.toLowerCase() === raw) || "";
}

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function clip(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

async function requestJson(url, { method = "GET", headers = {}, json, form } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      ...headers,
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: json ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: clip(text) };
    }
  }
  return { ok: response.ok, status: response.status, data };
}

function failure(name, result) {
  const data = result.data || {};
  const detail =
    data.message ||
    data.error ||
    (Array.isArray(data.errors) && (data.errors[0]?.detail || data.errors[0]?.title)) ||
    "";
  return {
    webhookRegistered: false,
    webhookUrl: publicWebhookUrl(),
    webhookMessage: clip(detail) || `${name} did not accept the webhook (${result.status}).`,
  };
}

async function registerTwilio(account, url) {
  const auth = basicAuth(account.accountSid, account.authToken);
  const listed = await requestJson(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account.accountSid)}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(account.phoneNumber)}`,
    { headers: { Authorization: auth } }
  );
  if (!listed.ok) return failure("Twilio", listed);
  const match = listed.data.incoming_phone_numbers?.[0];
  if (!match?.sid) {
    return {
      webhookRegistered: false,
      webhookUrl: url,
      webhookMessage: "That phone number was not found on this Twilio account.",
    };
  }
  const updated = await requestJson(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account.accountSid)}/IncomingPhoneNumbers/${encodeURIComponent(match.sid)}.json`,
    {
      method: "POST",
      headers: { Authorization: auth },
      form: {
        SmsUrl: url,
        SmsMethod: "POST",
        VoiceUrl: twilioIncomingUrl(),
        VoiceMethod: "POST",
        StatusCallback: twilioStatusUrl(),
        StatusCallbackMethod: "POST",
      },
    }
  );
  if (!updated.ok) return failure("Twilio", updated);
  return {
    webhookRegistered: true,
    webhookUrl: url,
    webhookMessage: "Twilio will send new texts and calls to Model 31.",
  };
}

async function registerTwilioVoice(account) {
  const auth = basicAuth(account.accountSid, account.authToken);
  const listed = await requestJson(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account.accountSid)}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(account.phoneNumber)}`,
    { headers: { Authorization: auth } }
  );
  if (!listed.ok) return failure("Twilio", listed);
  const match = listed.data.incoming_phone_numbers?.[0];
  if (!match?.sid) {
    return {
      webhookRegistered: false,
      webhookUrl: twilioIncomingUrl(),
      webhookMessage: "That phone number was not found on this Twilio account.",
    };
  }
  const updated = await requestJson(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account.accountSid)}/IncomingPhoneNumbers/${encodeURIComponent(match.sid)}.json`,
    {
      method: "POST",
      headers: { Authorization: auth },
      form: {
        VoiceUrl: twilioIncomingUrl(),
        VoiceMethod: "POST",
        StatusCallback: twilioStatusUrl(),
        StatusCallbackMethod: "POST",
      },
    }
  );
  if (!updated.ok) return failure("Twilio", updated);
  return {
    webhookRegistered: true,
    webhookUrl: twilioIncomingUrl(),
    webhookMessage: "Twilio will send new calls to Model 31.",
  };
}

async function registerTelnyxVoice(account) {
  const headers = { Authorization: `Bearer ${account.authToken}` };
  const listed = await requestJson(
    `https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(account.phoneNumber)}`,
    { headers }
  );
  if (!listed.ok) return failure("Telnyx", listed);
  const number = listed.data.data?.[0];
  if (!number?.id) {
    return {
      webhookRegistered: false,
      webhookUrl: telnyxIncomingUrl(),
      webhookMessage: "That phone number was not found on this Telnyx account.",
    };
  }

  const apps = await requestJson(
    "https://api.telnyx.com/v2/texml_applications?filter[friendly_name]=Model%2031%20Voice&page[size]=50",
    { headers }
  );
  if (!apps.ok) return failure("Telnyx", apps);
  let appId =
    (apps.data.data || []).find((item) => item.friendly_name === "Model 31 Voice")?.id || "";
  const voiceBody = {
    friendly_name: "Model 31 Voice",
    active: true,
    voice_url: telnyxIncomingUrl(),
    voice_method: "post",
    status_callback: telnyxStatusUrl(),
    status_callback_method: "post",
  };
  if (appId) {
    const updated = await requestJson(
      `https://api.telnyx.com/v2/texml_applications/${encodeURIComponent(appId)}`,
      { method: "PATCH", headers, json: voiceBody }
    );
    if (!updated.ok) return failure("Telnyx", updated);
  } else {
    const created = await requestJson("https://api.telnyx.com/v2/texml_applications", {
      method: "POST",
      headers,
      json: voiceBody,
    });
    if (!created.ok) return failure("Telnyx", created);
    appId = created.data.data?.id || "";
  }
  if (!appId) {
    return {
      webhookRegistered: false,
      webhookUrl: telnyxIncomingUrl(),
      webhookMessage: "Telnyx did not return a TeXML application id.",
    };
  }

  const assigned = await requestJson(
    `https://api.telnyx.com/v2/phone_numbers/${encodeURIComponent(number.id)}`,
    {
      method: "PATCH",
      headers,
      json: { connection_id: appId },
    }
  );
  if (!assigned.ok) return failure("Telnyx", assigned);
  return {
    webhookRegistered: true,
    webhookUrl: telnyxIncomingUrl(),
    webhookMessage: "Telnyx will send new calls to Model 31.",
    voiceSpanish: {
      supported: true,
      locale: "es-US",
      extraVendor: false,
      note: "TeXML Gather uses Google speech with es-US. Say uses Polly.Pedro-Neural.",
    },
  };
}

async function registerTelnyx(account, url) {
  const headers = { Authorization: `Bearer ${account.authToken}` };
  let profileId = account.carrierProfileId || "";
  if (!profileId) {
    const listed = await requestJson(
      `https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(account.phoneNumber)}`,
      { headers }
    );
    if (!listed.ok) return failure("Telnyx", listed);
    const number = listed.data.data?.[0];
    profileId = number?.messaging_profile_id || "";
    if (!profileId && number?.id) {
      const created = await requestJson("https://api.telnyx.com/v2/messaging_profiles", {
        method: "POST",
        headers,
        json: {
          name: "Model 31 SMS",
          webhook_url: url,
          webhook_api_version: "2",
        },
      });
      if (!created.ok) return failure("Telnyx", created);
      profileId = created.data.data?.id || "";
      const assigned = await requestJson(
        `https://api.telnyx.com/v2/phone_numbers/${encodeURIComponent(number.id)}/messaging`,
        {
          method: "PATCH",
          headers,
          json: { messaging_profile_id: profileId },
        }
      );
      if (!assigned.ok) return failure("Telnyx", assigned);
    }
  }
  if (!profileId) {
    return {
      webhookRegistered: false,
      webhookUrl: url,
      webhookMessage: "Telnyx needs a messaging profile on this phone number.",
    };
  }
  const updated = await requestJson(
    `https://api.telnyx.com/v2/messaging_profiles/${encodeURIComponent(profileId)}`,
    {
      method: "PATCH",
      headers,
      json: { webhook_url: url, webhook_api_version: "2" },
    }
  );
  if (!updated.ok) return failure("Telnyx", updated);
  return {
    webhookRegistered: true,
    webhookUrl: url,
    webhookMessage: "Telnyx will send new texts to Model 31.",
  };
}

function plivoVoiceFields() {
  return {
    answer_url: plivoIncomingUrl(),
    answer_method: "POST",
    hangup_url: plivoStatusUrl(),
    hangup_method: "POST",
  };
}

async function findPlivoApp(account) {
  const auth = basicAuth(account.accountSid, account.authToken);
  const base = `https://api.plivo.com/v1/Account/${encodeURIComponent(account.accountSid)}`;
  const listed = await requestJson(`${base}/Application/`, { headers: { Authorization: auth } });
  if (!listed.ok) return { ok: false, listed, auth, base, appId: "" };
  const objects = listed.data.objects || [];
  const appId =
    account.carrierProfileId ||
    objects.find((item) => item.app_name === "Model 31 SMS")?.app_id ||
    "";
  return { ok: true, listed, auth, base, appId };
}

async function registerPlivoVoice(account) {
  const found = await findPlivoApp(account);
  if (!found.ok) return failure("Plivo", found.listed);
  let appId = found.appId;
  if (appId) {
    const updated = await requestJson(`${found.base}/Application/${encodeURIComponent(appId)}/`, {
      method: "POST",
      headers: { Authorization: found.auth },
      json: plivoVoiceFields(),
    });
    if (!updated.ok) return failure("Plivo", updated);
  } else {
    const created = await requestJson(`${found.base}/Application/`, {
      method: "POST",
      headers: { Authorization: found.auth },
      json: {
        app_name: "Model 31 SMS",
        message_url: publicWebhookUrl(),
        message_method: "POST",
        ...plivoVoiceFields(),
      },
    });
    if (!created.ok) return failure("Plivo", created);
    appId = created.data.app_id || "";
  }
  if (!appId) {
    return {
      webhookRegistered: false,
      webhookUrl: plivoIncomingUrl(),
      webhookMessage: "Plivo did not return an application id.",
    };
  }
  const number = String(account.phoneNumber || "").replace(/^\+/, "");
  const linked = await requestJson(`${found.base}/Number/${encodeURIComponent(number)}/`, {
    method: "POST",
    headers: { Authorization: found.auth },
    json: { app_id: appId },
  });
  if (!linked.ok) return failure("Plivo", linked);
  return {
    webhookRegistered: true,
    webhookUrl: plivoIncomingUrl(),
    webhookMessage: "Plivo will send new calls to Model 31.",
    voiceSpanish: {
      supported: true,
      locale: "es-US",
      extraVendor: false,
      note: "GetInput language es-US. Speak uses Polly.Pedro-Neural.",
    },
  };
}

async function registerPlivo(account, url) {
  const found = await findPlivoApp(account);
  if (!found.ok) return failure("Plivo", found.listed);
  let appId = found.appId;
  const appBody = {
    message_url: url,
    message_method: "POST",
    ...plivoVoiceFields(),
  };
  if (appId) {
    const updated = await requestJson(`${found.base}/Application/${encodeURIComponent(appId)}/`, {
      method: "POST",
      headers: { Authorization: found.auth },
      json: appBody,
    });
    if (!updated.ok) return failure("Plivo", updated);
  } else {
    const created = await requestJson(`${found.base}/Application/`, {
      method: "POST",
      headers: { Authorization: found.auth },
      json: {
        app_name: "Model 31 SMS",
        ...appBody,
      },
    });
    if (!created.ok) return failure("Plivo", created);
    appId = created.data.app_id || "";
  }
  const number = String(account.phoneNumber || "").replace(/^\+/, "");
  const linked = await requestJson(`${found.base}/Number/${encodeURIComponent(number)}/`, {
    method: "POST",
    headers: { Authorization: found.auth },
    json: { app_id: appId },
  });
  if (!linked.ok) return failure("Plivo", linked);
  return {
    webhookRegistered: true,
    webhookUrl: url,
    webhookMessage: "Plivo will send new texts and calls to Model 31.",
  };
}

function sinchNotice(url) {
  return {
    webhookRegistered: false,
    webhookUrl: url,
    webhookMessage: `In the Sinch dashboard, set this number's inbound callback to ${url}.`,
  };
}

function sinchVoiceNotice() {
  const webhookUrl = `${publicVoiceBase()}/sinch/incoming`;
  return {
    webhookRegistered: false,
    webhookUrl,
    webhookMessage:
      `Sinch Voice is not auto-set from SMS keys. In the Sinch Voice app, set the callback if you use SMS-only. ` +
      `Spanish speech on Voice Relay is Spain Spanish (es-ES), not US Latin American (es-US). Voice Relay is still preview. Do not build it until the client accepts Spain Spanish or a later US locale.`,
    voiceSpanish: {
      supported: "partial",
      locale: "es-ES",
      extraVendor: false,
      note: "Voice Relay STT lists Spanish as es-ES only. SMS credentials are not Voice API keys. Auto-set is not possible from the SMS service plan.",
    },
  };
}

function bandwidthVoiceNotice() {
  const webhookUrl = `${publicVoiceBase()}/bandwidth/incoming`;
  return {
    webhookRegistered: false,
    webhookUrl,
    webhookMessage:
      `Bandwidth Voice is not auto-set on a text application. In the Bandwidth dashboard, set this number's Voice callback to ${webhookUrl}. ` +
      `Bandwidth Gather already hears Spanish (es-US / es-MX / es-419) with no extra speech vendor. We can turn Voice on when you want.`,
    voiceSpanish: {
      supported: true,
      locale: "es-US",
      extraVendor: false,
      note: "Native BXML Gather speech supports es-US, es-MX, and es-419. No extra speech vendor. Voice adapter is not wired yet.",
    },
  };
}

async function registerBandwidth(account, url) {
  if (!account.carrierProfileId) {
    return {
      webhookRegistered: false,
      webhookUrl: url,
      webhookMessage: "Bandwidth needs an application id before the callback can be saved.",
    };
  }
  const auth = basicAuth(account.accountSid, account.authToken);
  const endpoint = `https://api.bandwidth.com/api/accounts/${encodeURIComponent(account.accountSid)}/applications/${encodeURIComponent(account.carrierProfileId)}`;
  const current = await requestJson(endpoint, { headers: { Authorization: auth } });
  if (!current.ok) return failure("Bandwidth", current);
  const updated = await requestJson(endpoint, {
    method: "PUT",
    headers: { Authorization: auth },
    json: {
      ...current.data,
      serviceType: current.data.serviceType || "Messaging-V2",
      inboundCallbackUrl: url,
    },
  });
  if (!updated.ok) return failure("Bandwidth", updated);
  return {
    webhookRegistered: true,
    webhookUrl: url,
    webhookMessage: "Bandwidth will send new texts to Model 31.",
  };
}

async function registerVoiceWebhook(account) {
  try {
    if (account.providerType === "Twilio") {
      const voice = await registerTwilioVoice(account);
      return {
        ...voice,
        voiceSpanish: {
          supported: true,
          locale: "es-US",
          extraVendor: false,
          note: "Gather language es-US. Say uses Google.es-US-Neural2-B.",
        },
      };
    }
    if (account.providerType === "Telnyx") return await registerTelnyxVoice(account);
    if (account.providerType === "Plivo") return await registerPlivoVoice(account);
    if (account.providerType === "Sinch") return sinchVoiceNotice();
    if (account.providerType === "Bandwidth") return bandwidthVoiceNotice();
    return {
      webhookRegistered: false,
      webhookUrl: publicWebhookUrl(),
      webhookMessage: "This voice company is not supported.",
    };
  } catch (err) {
    return {
      webhookRegistered: false,
      webhookUrl: publicWebhookUrl(),
      webhookMessage: clip(err.message) || "The voice company could not be updated.",
    };
  }
}

function mergeVoiceIntoSms(sms, voice) {
  return {
    webhookRegistered: Boolean(sms.webhookRegistered),
    webhookUrl: sms.webhookUrl,
    webhookMessage: `${sms.webhookMessage || ""} ${voice.webhookMessage || ""}`.trim(),
    voiceWebhookRegistered: Boolean(voice.webhookRegistered),
    voiceWebhookUrl: voice.webhookUrl,
    voiceSpanish: voice.voiceSpanish || null,
  };
}

async function registerInboundWebhook(account) {
  const url = publicWebhookUrl();
  try {
    if (account.providerType === "Twilio") return await registerTwilio(account, url);
    if (account.providerType === "Telnyx") {
      const sms = await registerTelnyx(account, url);
      const voice = await registerTelnyxVoice(account);
      return mergeVoiceIntoSms(sms, voice);
    }
    if (account.providerType === "Plivo") {
      const sms = await registerPlivo(account, url);
      return mergeVoiceIntoSms(sms, {
        webhookRegistered: sms.webhookRegistered,
        webhookUrl: plivoIncomingUrl(),
        webhookMessage: sms.webhookRegistered
          ? "Plivo will send new calls to Model 31."
          : sms.webhookMessage,
        voiceSpanish: {
          supported: true,
          locale: "es-US",
          extraVendor: false,
          note: "GetInput language es-US. Speak uses Polly.Pedro-Neural.",
        },
      });
    }
    if (account.providerType === "Sinch") {
      return mergeVoiceIntoSms(sinchNotice(url), sinchVoiceNotice());
    }
    if (account.providerType === "Bandwidth") {
      const sms = await registerBandwidth(account, url);
      return mergeVoiceIntoSms(sms, bandwidthVoiceNotice());
    }
    return {
      webhookRegistered: false,
      webhookUrl: url,
      webhookMessage: "This text company is not supported.",
    };
  } catch (err) {
    return {
      webhookRegistered: false,
      webhookUrl: url,
      webhookMessage: clip(err.message) || "The text company could not be updated.",
    };
  }
}

async function sendSms(account, { to, body }) {
  const text = String(body || "").trim();
  if (!text) throw new Error("Reply text is empty");

  if (account.providerType === "Twilio") {
    const result = await requestJson(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account.accountSid)}/Messages.json`,
      {
        method: "POST",
        headers: { Authorization: basicAuth(account.accountSid, account.authToken) },
        form: { From: account.phoneNumber, To: to, Body: text },
      }
    );
    if (!result.ok) throw new Error(failure("Twilio", result).webhookMessage);
    return;
  }

  if (account.providerType === "Telnyx") {
    const result = await requestJson("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: { Authorization: `Bearer ${account.authToken}` },
      json: { from: account.phoneNumber, to, text },
    });
    if (!result.ok) throw new Error(failure("Telnyx", result).webhookMessage);
    return;
  }

  if (account.providerType === "Plivo") {
    const result = await requestJson(
      `https://api.plivo.com/v1/Account/${encodeURIComponent(account.accountSid)}/Message/`,
      {
        method: "POST",
        headers: { Authorization: basicAuth(account.accountSid, account.authToken) },
        json: { src: account.phoneNumber, dst: to, text },
      }
    );
    if (!result.ok) throw new Error(failure("Plivo", result).webhookMessage);
    return;
  }

  if (account.providerType === "Sinch") {
    const planId = account.carrierProfileId;
    if (!planId) throw new Error("Sinch needs a service plan id.");
    const region = process.env.SMS_SINCH_REGION || "us";
    const result = await requestJson(
      `https://${encodeURIComponent(region)}.sms.api.sinch.com/xms/v1/${encodeURIComponent(planId)}/batches`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${account.authToken}` },
        json: { from: account.phoneNumber, to: [to], body: text },
      }
    );
    if (!result.ok) throw new Error(failure("Sinch", result).webhookMessage);
    return;
  }

  if (account.providerType === "Bandwidth") {
    if (!account.carrierProfileId) throw new Error("Bandwidth needs an application id.");
    const result = await requestJson(
      `https://messaging.bandwidth.com/api/v2/users/${encodeURIComponent(account.accountSid)}/messages`,
      {
        method: "POST",
        headers: { Authorization: basicAuth(account.accountSid, account.authToken) },
        json: {
          from: account.phoneNumber,
          to: [to],
          text,
          applicationId: account.carrierProfileId,
        },
      }
    );
    if (!result.ok) throw new Error(failure("Bandwidth", result).webhookMessage);
    return;
  }

  throw new Error("This text company is not supported.");
}

module.exports = {
  PROVIDERS,
  canonicalProvider,
  publicWebhookUrl,
  registerInboundWebhook,
  registerVoiceWebhook,
  registerTwilioVoice,
  registerTelnyxVoice,
  registerPlivoVoice,
  sendSms,
};
