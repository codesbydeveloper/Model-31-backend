/**
 * STEP 4 answer timing.
 * after_hours: staff ring during business hours, AI immediately after hours.
 * missed: staff ring first on every call.
 * all: AI answers every call.
 */
const { partsInZone, validZone } = require("../utils/dealerClock");
const { normalizePhone } = require("../utils/smsPhone");

const ANSWER_MODES = ["all", "missed", "after_hours"];
const DEFAULT_MODE = "after_hours";
const DEFAULT_RING_SECONDS = 25;
const DEFAULT_HOURS = {
  sun: null,
  mon: { open: "09:00", close: "19:00" },
  tue: { open: "09:00", close: "19:00" },
  wed: { open: "09:00", close: "19:00" },
  thu: { open: "09:00", close: "19:00" },
  fri: { open: "09:00", close: "19:00" },
  sat: { open: "09:00", close: "18:00" },
};
const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY = {
  Sun: "sun",
  Mon: "mon",
  Tue: "tue",
  Wed: "wed",
  Thu: "thu",
  Fri: "fri",
  Sat: "sat",
};

function normalizeAnswerMode(value) {
  const raw = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (["all", "all_calls", "ai_first", "ai"].includes(raw)) return "all";
  if (["missed", "missed_calls", "missed_call"].includes(raw)) return "missed";
  if (["after_hours", "afterhours", "after_hour"].includes(raw)) return "after_hours";
  return DEFAULT_MODE;
}

function clampRingSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_RING_SECONDS;
  return Math.min(60, Math.max(10, Math.round(n)));
}

function clockMinutes(value) {
  const match = String(value || "")
    .trim()
    .match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function parseDayHours(value) {
  if (value == null || value === "" || value === false) return null;
  if (typeof value === "string") {
    const [open, close] = value.split("-").map((item) => item.trim());
    if (clockMinutes(open) == null || clockMinutes(close) == null) return null;
    return { open, close };
  }
  if (typeof value !== "object") return null;
  const open = String(value.open || value.start || "").trim();
  const close = String(value.close || value.end || "").trim();
  if (clockMinutes(open) == null || clockMinutes(close) == null) return null;
  return { open, close };
}

function parseVoiceHours(raw) {
  let source = raw;
  if (typeof raw === "string") {
    try {
      source = JSON.parse(raw);
    } catch {
      source = null;
    }
  }
  if (!source || typeof source !== "object") {
    return { ...DEFAULT_HOURS };
  }
  const hours = {};
  DAY_KEYS.forEach((day) => {
    hours[day] = Object.prototype.hasOwnProperty.call(source, day)
      ? parseDayHours(source[day])
      : DEFAULT_HOURS[day];
  });
  return hours;
}

function dayKey(date, timeZone) {
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone: validZone(timeZone),
    weekday: "short",
  }).format(date);
  return WEEKDAY[label] || "mon";
}

function isWithinBusinessHours(dealer, date = new Date()) {
  const zone = validZone(dealer?.timezone);
  const hours = parseVoiceHours(dealer?.voice_hours_json);
  const day = hours[dayKey(date, zone)];
  if (!day) return false;
  const open = clockMinutes(day.open);
  const close = clockMinutes(day.close);
  if (open == null || close == null) return false;
  const parts = partsInZone(date, zone);
  const now = parts.hour * 60 + parts.minute;
  if (close > open) return now >= open && now < close;
  return now >= open || now < close;
}

function shouldStaffRingFirst(dealer, date = new Date()) {
  const mode = normalizeAnswerMode(dealer?.voice_answer_mode);
  if (mode === "all") return false;
  if (mode === "missed") return true;
  return isWithinBusinessHours(dealer, date);
}

function salesLinePhones(dealer) {
  const phone = normalizePhone(dealer?.phone);
  return phone ? [phone] : [];
}

module.exports = {
  ANSWER_MODES,
  DEFAULT_MODE,
  DEFAULT_RING_SECONDS,
  DEFAULT_HOURS,
  normalizeAnswerMode,
  clampRingSeconds,
  parseVoiceHours,
  isWithinBusinessHours,
  shouldStaffRingFirst,
  salesLinePhones,
};
