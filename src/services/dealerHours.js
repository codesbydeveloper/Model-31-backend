/**
 * The dealer's real store hours (dealerships.voice_hours_json + timezone).
 * Every channel (voice, SMS, email) states and books times only inside these hours.
 */
const pool = require("../config/database");
const { parseVoiceHours } = require("./voiceAnswerMode");
const { partsInZone, validZone } = require("../utils/dealerClock");

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_ES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const CACHE_MS = 60 * 1000;
const cache = new Map();

function toMinutes(hhmm) {
  const match = String(hhmm || "").match(/^(\d{1,2}):(\d{2})$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function clockLabel(mins, lang = "en") {
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const h12 = h24 % 12 || 12;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const time = m ? `${h12}:${String(m).padStart(2, "0")}` : `${h12}`;
  return lang === "es" ? `${time} ${suffix}` : `${time} ${suffix}`;
}

/** { open, close } in minutes for weekday index 0..6 (Sunday = 0), or null when closed. */
function dayWindow(hours, weekdayIndex) {
  const day = hours?.[DAY_KEYS[weekdayIndex]];
  if (!day) return null;
  const open = toMinutes(day.open);
  const close = toMinutes(day.close);
  if (open == null || close == null || close <= open) return null;
  return { open, close };
}

/** A visit may start at opening time and must start before closing time. */
function slotWithinDealerHours(hours, weekdayIndex, hour, minute = 0) {
  const win = dayWindow(hours, weekdayIndex);
  if (!win) return false;
  const at = hour * 60 + minute;
  return at >= win.open && at < win.close;
}

/** "Monday to Saturday 10 AM to 7 PM; closed Sunday" (or Spanish). */
function describeHours(hours, lang = "en") {
  const es = lang === "es";
  const names = es ? DAY_ES : DAY_EN;
  const order = [1, 2, 3, 4, 5, 6, 0];
  const groups = [];
  for (const idx of order) {
    const win = dayWindow(hours, idx);
    const key = win ? `${win.open}-${win.close}` : "closed";
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.days.push(idx);
    else groups.push({ key, win, days: [idx] });
  }
  const parts = groups.map(({ win, days }) => {
    const first = names[days[0]];
    const lastDay = names[days[days.length - 1]];
    const span =
      days.length === 1 ? first : es ? `de ${first} a ${lastDay}` : `${first} to ${lastDay}`;
    if (!win) return es ? `${span} cerrado` : `closed ${span}`;
    const range = es
      ? `de ${clockLabel(win.open, "es")} a ${clockLabel(win.close, "es")}`
      : `${clockLabel(win.open)} to ${clockLabel(win.close)}`;
    return `${span} ${range}`;
  });
  return parts.join("; ");
}

function hoursFromDealer(dealer) {
  return parseVoiceHours(dealer?.voice_hours_json);
}

async function loadDealerHours(dealershipId) {
  const id = String(dealershipId || "").trim();
  if (!id) return { hours: parseVoiceHours(null), timeZone: "America/New_York", dealerName: "" };
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let row = null;
  try {
    const [rows] = await pool.query(
      `SELECT name, timezone, voice_hours_json FROM dealerships WHERE id = ? LIMIT 1`,
      [id]
    );
    row = rows[0] || null;
  } catch (err) {
    console.error("[HOURS] load failed:", err.message);
  }
  const value = {
    hours: hoursFromDealer(row),
    timeZone: validZone(row?.timezone),
    dealerName: String(row?.name || "").trim(),
  };
  cache.set(id, { at: Date.now(), value });
  return value;
}

const HOURS_QUESTION_RE =
  /\b(hours|what time (?:do|are) you (?:open|close)|when (?:do|are) you (?:open|close)|(?:are|is) (?:you|the (?:store|dealership|lot)) open|open (?:on|today|tomorrow|sunday|saturday|monday|tuesday|wednesday|thursday|friday|late|now)|close (?:today|tonight|tomorrow)|what time (?:you|y'?all) (?:open|close))\b|\b(horario|a qu[eé] hora (?:abren|cierran)|est[aá]n abiertos|abren (?:hoy|ma[nñ]ana|el|los)|cierran (?:hoy|ma[nñ]ana)|hasta qu[eé] hora)\b/i;

function asksStoreHours(text) {
  return HOURS_QUESTION_RE.test(String(text || ""));
}

/** Weekday the caller asked about ("tomorrow", "el domingo"), or null for "now / in general". */
function askedDayIndex(text, todayIdx) {
  const src = String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (!src) return null;
  if (/\b(today|tonight|right now|hoy|esta noche)\b/.test(src)) return todayIdx;
  if (/\bpasado manana\b|\bday after tomorrow\b/.test(src)) return (todayIdx + 2) % 7;
  const noMorning = src.replace(/(?:(?:de|por|en)\s+)?(?:la|esta)\s+manana/g, " ");
  if (/\btomorrow\b/.test(src) || /\bmanana\b/.test(noMorning)) return (todayIdx + 1) % 7;
  const es = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
  for (let i = 0; i < 7; i += 1) {
    if (new RegExp(`\\b(${DAY_EN[i].toLowerCase()}|${es[i]})s?\\b`).test(src)) return i;
  }
  return null;
}

/** One deterministic answer with the real hours, the asked day (or today's status), and closed days. */
function storeHoursAnswer(hours, timeZone, lang = "en", now = new Date(), askedText = "") {
  const es = lang === "es";
  const parts = partsInZone(now, validZone(timeZone));
  const today = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  const nowMins = parts.hour * 60 + parts.minute;
  const win = dayWindow(hours, today);
  const summary = describeHours(hours, lang);
  const asked = askedDayIndex(askedText, today);
  if (asked != null && asked !== today) {
    const w = dayWindow(hours, asked);
    const tomorrow = asked === (today + 1) % 7;
    const dayEs = tomorrow ? "Mañana" : `El ${DAY_ES[asked]}`;
    const dayEn = tomorrow ? `Tomorrow (${DAY_EN[asked]})` : `On ${DAY_EN[asked]}`;
    const daySentence = es
      ? w
        ? `${dayEs} abrimos de ${clockLabel(w.open, "es")} a ${clockLabel(w.close, "es")}.`
        : `${dayEs} estamos cerrados.`
      : w
        ? `${dayEn} we're open ${clockLabel(w.open)} to ${clockLabel(w.close)}.`
        : `${dayEn} we're closed.`;
    return `${daySentence} ${es ? `Nuestro horario es ${summary}.` : `Our hours are ${summary}.`}`;
  }
  let status;
  if (win && nowMins < win.open) {
    status = es ? `Hoy abrimos a las ${clockLabel(win.open, "es")}.` : `Today we open at ${clockLabel(win.open)}.`;
  } else if (win && nowMins < win.close) {
    status = es ? `Hoy estamos abiertos hasta las ${clockLabel(win.close, "es")}.` : `We're open today until ${clockLabel(win.close)}.`;
  } else {
    let next = null;
    for (let step = 1; step <= 7; step += 1) {
      const idx = (today + step) % 7;
      const w = dayWindow(hours, idx);
      if (w) {
        next = { idx, w, step };
        break;
      }
    }
    if (!next) status = "";
    else if (es) {
      const when = next.step === 1 ? "mañana" : `el ${DAY_ES[next.idx]}`;
      status = `${win ? "Ya cerramos por hoy" : "Hoy estamos cerrados"}; abrimos ${when} a las ${clockLabel(next.w.open, "es")}.`;
    } else {
      const when = next.step === 1 ? "tomorrow" : DAY_EN[next.idx];
      status = `${win ? "We're closed for today" : "We're closed today"}; we open ${when} at ${clockLabel(next.w.open)}.`;
    }
  }
  const line = es ? `Nuestro horario es ${summary}.` : `Our hours are ${summary}.`;
  return `${line} ${status}`.trim();
}

module.exports = {
  DAY_KEYS,
  DAY_EN,
  DAY_ES,
  dayWindow,
  slotWithinDealerHours,
  describeHours,
  hoursFromDealer,
  loadDealerHours,
  asksStoreHours,
  storeHoursAnswer,
  clockLabel,
};
