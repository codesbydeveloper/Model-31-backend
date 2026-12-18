/**
 * B8 dealership Voice settings.
 * F2 can save answer mode, ring seconds, hours, and the sales line here.
 */
const pool = require("../config/database");
const AppError = require("../utils/AppError");
const { normalizePhone } = require("../utils/smsPhone");
const {
  ANSWER_MODES,
  normalizeAnswerMode,
  clampRingSeconds,
  parseVoiceHours,
  salesLinePhones,
} = require("./voiceAnswerMode");

function phoneList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((item) => normalizePhone(item)).filter(Boolean))];
  }
  const one = normalizePhone(raw);
  return one ? [one] : [];
}

function publicSettings(row) {
  const hours = parseVoiceHours(row?.voice_hours_json);
  const stored = phoneList(row?.voice_staff_ring_phones);
  const staff = stored.length ? stored : salesLinePhones(row);
  const ringSeconds = clampRingSeconds(row?.voice_ring_seconds);
  const answerMode = normalizeAnswerMode(row?.voice_answer_mode);
  return {
    answerMode,
    voiceAnswerMode: answerMode,
    answerModes: ANSWER_MODES,
    ringSeconds,
    voiceRingSeconds: ringSeconds,
    hours,
    voiceHours: hours,
    timezone: row?.timezone || "America/New_York",
    mainSalesLine: staff[0] || "",
    staffRingPhones: staff,
    voiceStaffRingPhones: staff,
    bdcPhones: phoneList(row?.voice_bdc_phones),
    transferSeconds: Number(row?.voice_transfer_seconds) > 0 ? Number(row.voice_transfer_seconds) : 15,
    transferTarget: String(row?.voice_transfer_target || "senior_closer"),
  };
}

async function loadRow(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, phone, timezone, voice_answer_mode, voice_hours_json,
            voice_staff_ring_phones, voice_bdc_phones, voice_ring_seconds,
            voice_transfer_seconds, voice_transfer_target
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

async function getVoiceSettings(dealershipId) {
  const row = await loadRow(dealershipId);
  if (!row) throw new AppError("Dealership not found", 404);
  return publicSettings(row);
}

function readMode(body, current) {
  const raw =
    body.answerMode !== undefined
      ? body.answerMode
      : body.voiceAnswerMode !== undefined
        ? body.voiceAnswerMode
        : body.voice_answer_mode;
  if (raw === undefined) return normalizeAnswerMode(current.voice_answer_mode);
  const mode = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const normalized = normalizeAnswerMode(mode);
  const accepted = [
    "all",
    "all_calls",
    "ai_first",
    "ai",
    "missed",
    "missed_calls",
    "missed_call",
    "after_hours",
    "afterhours",
    "after_hour",
  ];
  if (!accepted.includes(mode)) {
    throw new AppError("answerMode must be all, missed, or after_hours", 400);
  }
  return normalized;
}

function readHours(body, current) {
  const raw =
    body.hours !== undefined
      ? body.hours
      : body.voiceHours !== undefined
        ? body.voiceHours
        : body.voice_hours_json;
  if (raw === undefined) return parseVoiceHours(current.voice_hours_json);
  if (raw == null || raw === "") return parseVoiceHours(null);
  if (typeof raw !== "object") {
    throw new AppError("hours must be an object of weekday open and close times", 400);
  }
  return parseVoiceHours(raw);
}

async function saveVoiceSettings(dealershipId, body = {}) {
  const current = await loadRow(dealershipId);
  if (!current) throw new AppError("Dealership not found", 404);

  const answerMode = readMode(body, current);
  const ringRaw =
    body.ringSeconds !== undefined
      ? body.ringSeconds
      : body.voiceRingSeconds !== undefined
        ? body.voiceRingSeconds
        : body.voice_ring_seconds;
  const ringSeconds =
    ringRaw === undefined ? clampRingSeconds(current.voice_ring_seconds) : clampRingSeconds(ringRaw);
  if (ringRaw !== undefined) {
    const n = Number(ringRaw);
    if (!Number.isFinite(n) || n < 10 || n > 60) {
      throw new AppError("ringSeconds must be between 10 and 60", 400);
    }
  }

  const hours = readHours(body, current);
  let staff = phoneList(current.voice_staff_ring_phones);
  if (body.staffRingPhones !== undefined || body.voiceStaffRingPhones !== undefined) {
    staff = phoneList(body.staffRingPhones !== undefined ? body.staffRingPhones : body.voiceStaffRingPhones);
  } else if (body.mainSalesLine !== undefined || body.salesLine !== undefined) {
    const line = body.mainSalesLine !== undefined ? body.mainSalesLine : body.salesLine;
    staff = phoneList(line);
    if (String(line || "").trim() && !staff.length) {
      throw new AppError("mainSalesLine must be a valid phone number", 400);
    }
  }

  let bdc = phoneList(current.voice_bdc_phones);
  if (body.bdcPhones !== undefined || body.voiceBdcPhones !== undefined || body.bdcTeamPhones !== undefined) {
    bdc = phoneList(
      body.bdcPhones !== undefined
        ? body.bdcPhones
        : body.voiceBdcPhones !== undefined
          ? body.voiceBdcPhones
          : body.bdcTeamPhones
    );
  }

  await pool.query(
    `UPDATE dealerships
     SET voice_answer_mode = ?,
         voice_ring_seconds = ?,
         voice_hours_json = ?,
         voice_staff_ring_phones = ?,
         voice_bdc_phones = ?
     WHERE id = ?`,
    [
      answerMode,
      ringSeconds,
      JSON.stringify(hours),
      staff.length ? JSON.stringify(staff) : null,
      bdc.length ? JSON.stringify(bdc) : null,
      dealershipId,
    ]
  );
  return getVoiceSettings(dealershipId);
}

module.exports = {
  getVoiceSettings,
  saveVoiceSettings,
  publicSettings,
};
