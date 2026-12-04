const pool = require("../config/database");
const { normalizePhone } = require("../utils/smsPhone");
const { validZone, isQuietHours, nextOpenUtc, formatUtcSql } = require("../utils/dealerClock");

// Rule B: customer timezone = lead state/ZIP -> phone area code -> dealer timezone.
// The result is saved on leads.timezone so later checks reuse it.

const STATE_TZ = {
  AL: "America/Chicago", AK: "America/Anchorage", AZ: "America/Phoenix", AR: "America/Chicago",
  CA: "America/Los_Angeles", CO: "America/Denver", CT: "America/New_York", DE: "America/New_York",
  DC: "America/New_York", FL: "America/New_York", GA: "America/New_York", HI: "Pacific/Honolulu",
  ID: "America/Boise", IL: "America/Chicago", IN: "America/Indiana/Indianapolis", IA: "America/Chicago",
  KS: "America/Chicago", KY: "America/New_York", LA: "America/Chicago", ME: "America/New_York",
  MD: "America/New_York", MA: "America/New_York", MI: "America/Detroit", MN: "America/Chicago",
  MS: "America/Chicago", MO: "America/Chicago", MT: "America/Denver", NE: "America/Chicago",
  NV: "America/Los_Angeles", NH: "America/New_York", NJ: "America/New_York", NM: "America/Denver",
  NY: "America/New_York", NC: "America/New_York", ND: "America/Chicago", OH: "America/New_York",
  OK: "America/Chicago", OR: "America/Los_Angeles", PA: "America/New_York", RI: "America/New_York",
  SC: "America/New_York", SD: "America/Chicago", TN: "America/Chicago", TX: "America/Chicago",
  UT: "America/Denver", VT: "America/New_York", VA: "America/New_York", WA: "America/Los_Angeles",
  WV: "America/New_York", WI: "America/Chicago", WY: "America/Denver", PR: "America/Puerto_Rico",
};

const STATE_NAMES = {
  ALABAMA: "AL", ALASKA: "AK", ARIZONA: "AZ", ARKANSAS: "AR", CALIFORNIA: "CA", COLORADO: "CO",
  CONNECTICUT: "CT", DELAWARE: "DE", "DISTRICT OF COLUMBIA": "DC", FLORIDA: "FL", GEORGIA: "GA",
  HAWAII: "HI", IDAHO: "ID", ILLINOIS: "IL", INDIANA: "IN", IOWA: "IA", KANSAS: "KS",
  KENTUCKY: "KY", LOUISIANA: "LA", MAINE: "ME", MARYLAND: "MD", MASSACHUSETTS: "MA",
  MICHIGAN: "MI", MINNESOTA: "MN", MISSISSIPPI: "MS", MISSOURI: "MO", MONTANA: "MT",
  NEBRASKA: "NE", NEVADA: "NV", "NEW HAMPSHIRE": "NH", "NEW JERSEY": "NJ", "NEW MEXICO": "NM",
  "NEW YORK": "NY", "NORTH CAROLINA": "NC", "NORTH DAKOTA": "ND", OHIO: "OH", OKLAHOMA: "OK",
  OREGON: "OR", PENNSYLVANIA: "PA", "RHODE ISLAND": "RI", "SOUTH CAROLINA": "SC",
  "SOUTH DAKOTA": "SD", TENNESSEE: "TN", TEXAS: "TX", UTAH: "UT", VERMONT: "VT",
  VIRGINIA: "VA", WASHINGTON: "WA", "WEST VIRGINIA": "WV", WISCONSIN: "WI", WYOMING: "WY",
  "PUERTO RICO": "PR",
};

const AREA_TZ = {};
function mapAreas(zone, codes) {
  for (const code of codes) AREA_TZ[String(code)] = zone;
}
mapAreas("America/New_York", [
  212, 215, 216, 234, 267, 315, 330, 347, 412, 413, 419, 440, 484, 508, 513, 516, 518, 570, 585,
  603, 607, 609, 610, 614, 617, 631, 646, 703, 716, 717, 718, 724, 732, 740, 757, 774, 781, 802,
  804, 814, 845, 848, 856, 857, 860, 862, 878, 908, 914, 917, 919, 929, 973, 978, 980, 984,
  201, 207, 239, 252, 305, 321, 324, 352, 386, 401, 404, 407, 470, 561, 678, 706, 727, 762, 770,
  786, 803, 813, 828, 843, 863, 864, 904, 912, 919, 941, 954,
]);
mapAreas("America/Detroit", [231, 248, 269, 313, 517, 586, 616, 734, 810, 906, 947, 989]);
mapAreas("America/Indiana/Indianapolis", [317, 463, 765, 812, 930]);
mapAreas("America/Chicago", [
  205, 217, 224, 251, 256, 262, 309, 312, 314, 316, 318, 319, 320, 334, 337, 405, 414, 417, 430,
  432, 469, 479, 501, 504, 507, 512, 515, 531, 539, 563, 573, 580, 601, 605, 608, 612, 615, 618,
  620, 629, 630, 636, 641, 651, 660, 662, 682, 701, 708, 712, 713, 715, 726, 731, 737, 763, 769,
  773, 785, 806, 815, 816, 817, 830, 832, 847, 850, 870, 872, 901, 903, 913, 918, 920, 931, 936,
  940, 952, 956, 972, 979, 985,
]);
mapAreas("America/Denver", [303, 307, 385, 406, 435, 505, 575, 719, 720, 801, 970]);
mapAreas("America/Boise", [208, 986]);
mapAreas("America/Phoenix", [480, 520, 602, 623, 928]);
mapAreas("America/Los_Angeles", [
  209, 213, 279, 310, 323, 341, 360, 408, 415, 424, 425, 442, 503, 509, 510, 530, 541, 559, 562,
  619, 626, 628, 650, 657, 661, 669, 702, 707, 714, 725, 747, 760, 775, 805, 818, 831, 858, 909,
  916, 925, 949, 951, 971,
]);
mapAreas("America/Anchorage", [907]);
mapAreas("Pacific/Honolulu", [808]);
mapAreas("America/Puerto_Rico", [787, 939]);

function timezoneFromZip(zip) {
  const match = String(zip || "").match(/\b(\d{5})(?:-\d{4})?\b/);
  if (!match) return "";
  const p = Number(match[1].slice(0, 3));
  if (p === 324 || p === 325) return "America/Chicago"; // FL panhandle
  if ((p >= 373 && p <= 374) || (p >= 376 && p <= 379)) return "America/New_York"; // east TN
  if (p >= 420 && p <= 427) return "America/Chicago"; // western KY
  if (p >= 798 && p <= 799) return "America/Denver"; // El Paso
  if (p === 838) return "America/Los_Angeles"; // northern ID panhandle
  if (p >= 6 && p <= 9) return "America/Puerto_Rico";
  if (p >= 10 && p <= 299) return "America/New_York";
  if (p >= 300 && p <= 349) return "America/New_York";
  if (p >= 350 && p <= 399) return "America/Chicago";
  if (p >= 400 && p <= 499) return "America/New_York";
  if (p >= 500 && p <= 599) return "America/Chicago";
  if (p >= 600 && p <= 699) return "America/Chicago";
  if (p >= 700 && p <= 797) return "America/Chicago";
  if (p >= 850 && p <= 865) return "America/Phoenix";
  if (p >= 800 && p <= 884) return "America/Denver";
  if (p >= 889 && p <= 961) return "America/Los_Angeles";
  if (p >= 967 && p <= 968) return "Pacific/Honolulu";
  if (p >= 970 && p <= 994) return "America/Los_Angeles";
  if (p >= 995 && p <= 999) return "America/Anchorage";
  return "";
}

function timezoneFromLocation(location) {
  const text = String(location || "").trim();
  if (!text) return "";
  const fromZip = timezoneFromZip(text);
  if (fromZip) return fromZip;
  const upper = text.toUpperCase();
  for (const [name, abbr] of Object.entries(STATE_NAMES)) {
    if (new RegExp(`\\b${name}\\b`).test(upper)) return STATE_TZ[abbr];
  }
  const tokens = upper.match(/\b[A-Z]{2}\b/g) || [];
  for (const token of tokens) {
    if (STATE_TZ[token]) return STATE_TZ[token];
  }
  return "";
}

function timezoneFromPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  const area = national.slice(0, 3);
  return AREA_TZ[area] || "";
}

async function resolveCustomerTimezone({ lead, phone, dealerTimeZone }) {
  const saved = lead?.timezone ? validZone(lead.timezone) : "";
  if (lead?.timezone && saved === String(lead.timezone).trim()) return saved;
  const resolved =
    timezoneFromLocation(lead?.location) ||
    timezoneFromPhone(phone || lead?.customer_phone) ||
    validZone(dealerTimeZone);
  if (lead?.id && resolved !== (lead.timezone || "")) {
    try {
      await pool.query(`UPDATE leads SET timezone = ? WHERE id = ?`, [resolved, lead.id]);
    } catch (err) {
      console.error("[TCPA] Could not save lead timezone:", err.message);
    }
  }
  return resolved;
}

async function logBlock({ dealershipId, leadId, phone, reason, path }) {
  try {
    await pool.query(
      `INSERT INTO sms_block_log (dealership_id, lead_id, phone, reason, path) VALUES (?, ?, ?, ?, ?)`,
      [dealershipId || null, leadId || null, phone || null, reason, path || null]
    );
  } catch (err) {
    console.error("[TCPA] Could not write sms_block_log:", err.message);
  }
}

function blocked(action, reason, extra = {}) {
  return { allowed: false, ok: false, action, reason, ...extra };
}

/**
 * One central TCPA check before any automatic SMS. Order is fixed:
 * OPTED_OUT -> A2P_NOT_REGISTERED -> QUIET_HOURS (hold) -> NO_CONSENT -> send.
 * Returns { allowed:true, action:'SEND', timezone } when the text may go now.
 */
async function tcpaConsentGuard({ dealershipId, leadId = null, phone = null, path = null, now = new Date() } = {}) {
  const [dealerRows] = await pool.query(
    `SELECT id, timezone, sms_a2p_status FROM dealerships WHERE id = ? LIMIT 1`,
    [dealershipId]
  );
  const dealer = dealerRows[0] || null;

  let lead = null;
  if (leadId) {
    const [rows] = await pool.query(
      `SELECT id, dealership_id, customer_phone, location, timezone, tcpa_consent_status, consent_timestamp, opted_out
       FROM leads WHERE id = ? LIMIT 1`,
      [leadId]
    );
    lead = rows[0] || null;
  }
  const cleanPhone = normalizePhone(phone || lead?.customer_phone || "") || phone || lead?.customer_phone || null;
  if (!lead && cleanPhone && dealershipId) {
    const [rows] = await pool.query(
      `SELECT id, dealership_id, customer_phone, location, timezone, tcpa_consent_status, consent_timestamp, opted_out
       FROM leads WHERE dealership_id = ? AND customer_phone = ? ORDER BY updated_at DESC LIMIT 1`,
      [dealershipId, cleanPhone]
    );
    lead = rows[0] || null;
  }
  const resolvedLeadId = lead?.id || leadId || null;
  const resolvedPhone = cleanPhone || lead?.customer_phone || null;

  // 1) Opted out forever (lead flag or STOP list).
  let optedOut = Boolean(Number(lead?.opted_out || 0));
  if (!optedOut && dealershipId && resolvedPhone) {
    const [rows] = await pool.query(
      `SELECT 1 AS opted FROM sms_opt_outs WHERE dealership_id = ? AND phone_number = ? LIMIT 1`,
      [dealershipId, resolvedPhone]
    );
    optedOut = Boolean(rows[0]);
  }
  if (optedOut) {
    await logBlock({ dealershipId, leadId: resolvedLeadId, phone: resolvedPhone, reason: "OPTED_OUT", path });
    return blocked("BLOCK", "OPTED_OUT", { leadId: resolvedLeadId, phone: resolvedPhone });
  }

  // 2) Dealer number must be A2P registered.
  if (!dealer || String(dealer.sms_a2p_status || "none").toLowerCase() !== "registered") {
    await logBlock({ dealershipId, leadId: resolvedLeadId, phone: resolvedPhone, reason: "A2P_NOT_REGISTERED", path });
    return blocked("BLOCK", "A2P_NOT_REGISTERED", { leadId: resolvedLeadId, phone: resolvedPhone });
  }

  // 3) Customer local time must be 8:00 AM - 9:00 PM, otherwise hold to next 8 AM.
  const timeZone = await resolveCustomerTimezone({
    lead,
    phone: resolvedPhone,
    dealerTimeZone: dealer.timezone,
  });
  if (isQuietHours(timeZone, now)) {
    const sendAfter = nextOpenUtc(timeZone, now);
    await logBlock({ dealershipId, leadId: resolvedLeadId, phone: resolvedPhone, reason: "QUIET_HOURS", path });
    return blocked("HOLD", "QUIET_HOURS", {
      leadId: resolvedLeadId,
      phone: resolvedPhone,
      timezone: timeZone,
      sendAfter,
      sendAfterSql: formatUtcSql(sendAfter),
    });
  }

  // 4) Lead must exist with consent = 1 and a consent date.
  if (!lead || Number(lead.tcpa_consent_status || 0) !== 1 || !lead.consent_timestamp) {
    await logBlock({ dealershipId, leadId: resolvedLeadId, phone: resolvedPhone, reason: "NO_CONSENT", path });
    return blocked("BLOCK", "NO_CONSENT", { leadId: resolvedLeadId, phone: resolvedPhone, timezone: timeZone });
  }

  // 5) All OK.
  return { allowed: true, ok: true, action: "SEND", reason: null, leadId: resolvedLeadId, phone: resolvedPhone, timezone: timeZone };
}

module.exports = {
  tcpaConsentGuard,
  checkTcpaConsent: tcpaConsentGuard,
  resolveCustomerTimezone,
  timezoneFromLocation,
  timezoneFromPhone,
};
