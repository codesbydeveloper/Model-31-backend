const pool = require("../config/database");
const { decryptToken } = require("../utils/tokenCrypto");

// Option 2: auto-read A2P status from Twilio and save sms_a2p_status.
// registered = approved campaign (VERIFIED)
// pending    = brand/campaign still in review
// none       = nothing found / not started / failed only
// Frontend already shows the badge from this field — no UI change needed.

const USA2P_SID = "QE2c6890da8086d771620e9b13fadeba0b";
const CACHE_MS = 15 * 60 * 1000;
const REGISTERED_RECHECK_MS = 60 * 60 * 1000;
const lastSync = new Map();

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

async function requestJson(url, headers) {
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(12000),
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }
  }
  return { ok: response.ok, status: response.status, data };
}

function normalizePhone(value) {
  return String(value || "").replace(/\D/g, "");
}

function rankStatus(status) {
  if (status === "registered") return 3;
  if (status === "pending") return 2;
  return 1;
}

function bestStatus(...statuses) {
  return statuses.reduce((best, next) => (rankStatus(next) > rankStatus(best) ? next : best), "none");
}

function mapBrandStatus(status) {
  const value = String(status || "").toUpperCase();
  if (value === "APPROVED") return "pending"; // brand ok, still need verified campaign for sends
  if (["PENDING", "IN_REVIEW"].includes(value)) return "pending";
  return "none";
}

function mapCampaignStatus(status) {
  const value = String(status || "").toUpperCase();
  if (value === "VERIFIED") return "registered";
  if (["PENDING", "IN_PROGRESS"].includes(value)) return "pending";
  return "none";
}

async function listBrandStatuses(auth) {
  const result = await requestJson(
    "https://messaging.twilio.com/v1/a2p/BrandRegistrations?PageSize=50",
    { Authorization: auth }
  );
  if (!result.ok) return { status: "none", details: `brand_http_${result.status}` };
  // Twilio list shape is usually { brands: [...] }.
  const brands = Array.isArray(result.data.brands)
    ? result.data.brands
    : Array.isArray(result.data.data)
      ? result.data.data
      : [];
  let status = "none";
  for (const brand of brands) {
    status = bestStatus(status, mapBrandStatus(brand.status));
  }
  return { status, details: `brands=${brands.length}` };
}

async function campaignStatusForService(auth, messagingServiceSid) {
  const listed = await requestJson(
    `https://messaging.twilio.com/v1/Services/${encodeURIComponent(messagingServiceSid)}/Compliance/Usa2p?PageSize=20`,
    { Authorization: auth }
  );
  if (listed.ok) {
    const campaigns = Array.isArray(listed.data.compliance)
      ? listed.data.compliance
      : Array.isArray(listed.data.data)
        ? listed.data.data
        : [];
    let status = "none";
    for (const campaign of campaigns) {
      status = bestStatus(status, mapCampaignStatus(campaign.campaign_status || campaign.campaignStatus));
    }
    if (campaigns.length) return status;
  }

  const one = await requestJson(
    `https://messaging.twilio.com/v1/Services/${encodeURIComponent(messagingServiceSid)}/Compliance/Usa2p/${USA2P_SID}`,
    { Authorization: auth }
  );
  if (!one.ok) return "none";
  return mapCampaignStatus(one.data.campaign_status || one.data.campaignStatus);
}

async function findMessagingServiceForPhone(auth, phoneNumber) {
  const wanted = normalizePhone(phoneNumber);
  const services = await requestJson("https://messaging.twilio.com/v1/Services?PageSize=50", {
    Authorization: auth,
  });
  if (!services.ok) return "";
  const rows = Array.isArray(services.data.services)
    ? services.data.services
    : Array.isArray(services.data.data)
      ? services.data.data
      : [];

  for (const service of rows) {
    const sid = service.sid;
    if (!sid) continue;
    const numbers = await requestJson(
      `https://messaging.twilio.com/v1/Services/${encodeURIComponent(sid)}/PhoneNumbers?PageSize=50`,
      { Authorization: auth }
    );
    if (!numbers.ok) continue;
    const phoneRows = Array.isArray(numbers.data.phone_numbers)
      ? numbers.data.phone_numbers
      : Array.isArray(numbers.data.data)
        ? numbers.data.data
        : [];
    for (const row of phoneRows) {
      if (normalizePhone(row.phone_number || row.phoneNumber) === wanted) return sid;
    }
  }
  return "";
}

async function readTwilioA2pStatus({ accountSid, authToken, phoneNumber }) {
  const auth = basicAuth(accountSid, authToken);
  const brand = await listBrandStatuses(auth);

  let campaignStatus = "none";
  const serviceSid = phoneNumber ? await findMessagingServiceForPhone(auth, phoneNumber) : "";
  if (serviceSid) {
    campaignStatus = await campaignStatusForService(auth, serviceSid);
  } else {
    // No number on a Messaging Service yet — still scan services for any verified campaign.
    const services = await requestJson("https://messaging.twilio.com/v1/Services?PageSize=20", {
      Authorization: auth,
    });
    if (services.ok) {
      const rows = Array.isArray(services.data.services)
        ? services.data.services
        : Array.isArray(services.data.data)
          ? services.data.data
          : [];
      for (const service of rows.slice(0, 10)) {
        if (!service.sid) continue;
        campaignStatus = bestStatus(campaignStatus, await campaignStatusForService(auth, service.sid));
        if (campaignStatus === "registered") break;
      }
    }
  }

  return {
    status: bestStatus(campaignStatus, brand.status === "pending" ? "pending" : "none"),
    source: "twilio",
    details: `${brand.details}; service=${serviceSid || "none"}; campaign=${campaignStatus}`,
  };
}

function shouldSyncNow(dealershipId, currentStatus) {
  const previous = lastSync.get(dealershipId);
  if (!previous) return true;
  const age = Date.now() - previous.at;
  if (currentStatus === "registered") return age >= REGISTERED_RECHECK_MS;
  return age >= CACHE_MS;
}

async function persistStatus(dealershipId, status) {
  await pool.query(`UPDATE dealerships SET sms_a2p_status = ? WHERE id = ?`, [status, dealershipId]);
}

/**
 * Sync one dealership's A2P badge from the carrier.
 * Returns { status, synced, changed, reason }.
 */
async function syncDealershipA2pStatus(dealershipId, { force = false } = {}) {
  const [rows] = await pool.query(
    `SELECT id, sms_provider, sms_account_sid, sms_auth_token, sms_phone_number, sms_a2p_status
     FROM dealerships WHERE id = ? LIMIT 1`,
    [dealershipId]
  );
  const row = rows[0];
  if (!row) return { status: "none", synced: false, changed: false, reason: "missing_dealer" };

  const current = String(row.sms_a2p_status || "none").toLowerCase();
  if (!force && !shouldSyncNow(dealershipId, current)) {
    return { status: current, synced: false, changed: false, reason: "cached" };
  }

  const provider = String(row.sms_provider || "").toLowerCase();
  if (provider !== "twilio") {
    lastSync.set(dealershipId, { at: Date.now(), status: current });
    return { status: current, synced: false, changed: false, reason: "provider_not_twilio" };
  }
  if (!row.sms_account_sid || !row.sms_auth_token) {
    return { status: current, synced: false, changed: false, reason: "missing_credentials" };
  }

  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch (err) {
    console.error(`[A2P] ${dealershipId}: token decrypt failed:`, err.message);
    return { status: current, synced: false, changed: false, reason: "bad_token" };
  }

  try {
    const remote = await readTwilioA2pStatus({
      accountSid: row.sms_account_sid,
      authToken,
      phoneNumber: row.sms_phone_number,
    });
    lastSync.set(dealershipId, { at: Date.now(), status: remote.status });
    if (remote.status !== current) {
      await persistStatus(dealershipId, remote.status);
      console.log(`[A2P] ${dealershipId}: ${current} -> ${remote.status} (${remote.details})`);
      return { status: remote.status, synced: true, changed: true, reason: remote.details, source: remote.source };
    }
    return { status: current, synced: true, changed: false, reason: remote.details, source: remote.source };
  } catch (err) {
    console.error(`[A2P] ${dealershipId}: sync failed:`, err.message);
    lastSync.set(dealershipId, { at: Date.now(), status: current });
    return { status: current, synced: false, changed: false, reason: err.message };
  }
}

/**
 * Background sweep: refresh Twilio dealers that are still none/pending,
 * plus a light recheck of registered ones.
 */
async function syncPendingA2pStatuses() {
  const [rows] = await pool.query(
    `SELECT id FROM dealerships
     WHERE LOWER(sms_provider) = 'twilio'
       AND sms_account_sid IS NOT NULL
       AND sms_auth_token IS NOT NULL
       AND (
         LOWER(COALESCE(sms_a2p_status, 'none')) IN ('none', 'pending')
         OR LOWER(COALESCE(sms_a2p_status, 'none')) = 'registered'
       )
     ORDER BY updated_at DESC
     LIMIT 25`
  );
  let checked = 0;
  let changed = 0;
  for (const row of rows) {
    const result = await syncDealershipA2pStatus(row.id);
    checked += 1;
    if (result.changed) changed += 1;
  }
  if (checked) {
    console.log(`[A2P] Sweep checked ${checked}, updated ${changed}.`);
  }
  return { checked, changed };
}

module.exports = {
  syncDealershipA2pStatus,
  syncPendingA2pStatuses,
  readTwilioA2pStatus,
};
