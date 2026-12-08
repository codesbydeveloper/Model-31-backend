/**
 * Parse appointment date/time in dealer timezone → UTC starts_at.
 */
const { zonedToUtc, formatUtcSql, validZone } = require("../utils/dealerClock");

function pad(n) {
  return String(n).padStart(2, "0");
}

function parseHourMinute(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;

  const ampm = text.match(/^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)$/i);
  if (ampm) {
    let hour = Number(ampm[1]);
    const minute = Number(ampm[2] || 0);
    const period = String(ampm[3] || "").toLowerCase().replace(/\./g, "");
    if (period.startsWith("p") && hour < 12) hour += 12;
    if (period.startsWith("a") && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
  }

  const military = text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (military) {
    const hour = Number(military[1]);
    const minute = Number(military[2]);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
  }

  return null;
}

function parseDateParts(dateValue) {
  if (dateValue instanceof Date && !Number.isNaN(dateValue.getTime())) {
    // MySQL DATE often arrives as UTC midnight Date — use UTC y/m/d
    return {
      year: dateValue.getUTCFullYear(),
      month: dateValue.getUTCMonth() + 1,
      day: dateValue.getUTCDate(),
    };
  }
  const text = String(dateValue || "").trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function computeAppointmentStartsAt({ date, time, timezone }) {
  const d = parseDateParts(date);
  const t = parseHourMinute(time);
  if (!d || !t) return null;
  return zonedToUtc(validZone(timezone), d.year, d.month, d.day, t.hour, t.minute);
}

function formatAppointmentLabel(date, time) {
  const d = parseDateParts(date);
  const dateBit = d ? `${d.year}-${pad(d.month)}-${pad(d.day)}` : String(date || "");
  return `${dateBit} at ${String(time || "").trim()}`.trim();
}

module.exports = {
  parseHourMinute,
  parseDateParts,
  computeAppointmentStartsAt,
  formatAppointmentLabel,
  formatUtcSql,
};
