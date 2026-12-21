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
  if (Array.isArray(source.holidays)) {
    hours.holidays = source.holidays
      .map((d) => String(d || "").trim())
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  }
  return hours;
}

function dayKey(date, timeZone) {
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone: validZone(timeZone),
    weekday: "short",
  }).format(date);
  return WEEKDAY[label] || "mon";
}

const DAY_NAMES = {
  sun: "Sunday",
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
};

const DAY_NAMES_ES = {
  sun: "domingo",
  mon: "lunes",
  tue: "martes",
  wed: "miércoles",
  thu: "jueves",
  fri: "viernes",
  sat: "sábado",
};

function formatClock12(hhmm) {
  const mins = clockMinutes(hhmm);
  if (mins == null) return "9 AM";
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 || 12;
  return m === 0 ? `${h12} ${suffix}` : `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

function parseHolidays(raw) {
  let source = raw;
  if (typeof raw === "string") {
    try {
      source = JSON.parse(raw);
    } catch {
      source = null;
    }
  }
  const list = Array.isArray(source?.holidays) ? source.holidays : [];
  return new Set(list.map((d) => String(d || "").trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)));
}

function dateIsoInZone(date, timeZone) {
  const p = partsInZone(date, timeZone);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/**
 * Compute the dealer's next opening time from their real per-day hours + timezone
 * (skipping closed days and optional holidays in voice_hours_json.holidays).
 * Returns { phrase, shortLabel, dayKey, openTime }.
 */
function nextOpeningInfo(dealer, date = new Date()) {
  const zone = validZone(dealer?.timezone);
  const hours = parseVoiceHours(dealer?.voice_hours_json);
  const holidays = parseHolidays(dealer?.voice_hours_json);
  const todayKey = dayKey(date, zone);
  const todayIso = dateIsoInZone(date, zone);
  const todayHours = holidays.has(todayIso) ? null : hours[todayKey];
  const parts = partsInZone(date, zone);
  const nowMins = parts.hour * 60 + parts.minute;

  // Before opening today
  if (todayHours) {
    const openMins = clockMinutes(todayHours.open);
    if (openMins != null && nowMins < openMins) {
      const timeStr = formatClock12(todayHours.open);
      return {
        phrase: `today at ${timeStr}`,
        phraseEs: `hoy a las ${timeStr}`,
        shortLabel: `today ${timeStr}`,
        dayKey: todayKey,
        openTime: timeStr,
      };
    }
  }

  // Search forward up to 14 days for the next open non-holiday day
  for (let offset = 1; offset <= 14; offset += 1) {
    const probe = new Date(date.getTime() + offset * 86400000);
    const k = dayKey(probe, zone);
    const iso = dateIsoInZone(probe, zone);
    if (holidays.has(iso)) continue;
    const h = hours[k];
    if (!h || clockMinutes(h.open) == null) continue;
    const timeStr = formatClock12(h.open);
    const dayName = DAY_NAMES[k] || "Monday";
    const dayEs = DAY_NAMES_ES[k] || "lunes";
    if (offset === 1) {
      const phrase = todayHours
        ? `first thing tomorrow at ${timeStr}`
        : `first thing tomorrow (${dayName}) at ${timeStr}`;
      const phraseEs = todayHours
        ? `mañana a las ${timeStr}`
        : `mañana (${dayEs}) a las ${timeStr}`;
      return {
        phrase,
        phraseEs,
        shortLabel: `${dayName} ${timeStr}`,
        dayKey: k,
        openTime: timeStr,
      };
    }
    return {
      phrase: `first thing ${dayName} at ${timeStr}`,
      phraseEs: `el ${dayEs} a las ${timeStr}`,
      shortLabel: `${dayName} ${timeStr}`,
      dayKey: k,
      openTime: timeStr,
    };
  }

  return {
    phrase: "first thing tomorrow at 9 AM",
    phraseEs: "mañana a las 9 AM",
    shortLabel: "tomorrow 9 AM",
    dayKey: "mon",
    openTime: "9 AM",
  };
}

function isWithinBusinessHours(dealer, date = new Date()) {
  const zone = validZone(dealer?.timezone);
  const hours = parseVoiceHours(dealer?.voice_hours_json);
  const holidays = parseHolidays(dealer?.voice_hours_json);
  if (holidays.has(dateIsoInZone(date, zone))) return false;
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
  nextOpeningInfo,
  shouldStaffRingFirst,
  salesLinePhones,
};
