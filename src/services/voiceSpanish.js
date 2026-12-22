/**
 * Voice Brain Spanish (neutral Latin American / Miami-Cuban).
 * Never Spain Spanish (no vosotros, coche, ustedes-as-Spain).
 */

const UNITS = ["cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve"];
const TEENS = [
  "diez",
  "once",
  "doce",
  "trece",
  "catorce",
  "quince",
  "dieciséis",
  "diecisiete",
  "dieciocho",
  "diecinueve",
];
const TWENTIES = [
  "veinte",
  "veintiuno",
  "veintidós",
  "veintitrés",
  "veinticuatro",
  "veinticinco",
  "veintiséis",
  "veintisiete",
  "veintiocho",
  "veintinueve",
];
const TENS = ["", "", "veinte", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
const HUNDREDS = [
  "",
  "ciento",
  "doscientos",
  "trescientos",
  "cuatrocientos",
  "quinientos",
  "seiscientos",
  "setecientos",
  "ochocientos",
  "novecientos",
];

function under100(n) {
  if (n < 10) return UNITS[n];
  if (n < 20) return TEENS[n - 10];
  if (n < 30) return TWENTIES[n - 20];
  const tens = Math.floor(n / 10);
  const unit = n % 10;
  return unit ? `${TENS[tens]} y ${UNITS[unit]}` : TENS[tens];
}

function under1000(n) {
  if (n < 100) return under100(n);
  if (n === 100) return "cien";
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const head = hundreds === 1 ? "ciento" : HUNDREDS[hundreds];
  return rest ? `${head} ${under100(rest)}` : HUNDREDS[hundreds];
}

function numberToSpanish(raw) {
  const n = Math.round(Math.abs(Number(raw) || 0));
  if (n === 0) return "cero";
  const millions = Math.floor(n / 1e6);
  const thousands = Math.floor((n % 1e6) / 1000);
  const rest = n % 1000;
  const parts = [];
  if (millions === 1) parts.push("un millón");
  else if (millions) parts.push(`${under1000(millions)} millones`);
  if (thousands === 1) parts.push("mil");
  else if (thousands) {
    const thousandWords = under1000(thousands).replace(/^veintiuno$/, "veintiún");
    parts.push(`${thousandWords} mil`);
  }
  if (rest) parts.push(under1000(rest));
  return parts.join(" ");
}

function dollarsToSpanishSpoken(amount) {
  const n = Math.round(Number(amount));
  if (!(n > 0)) return "";
  const words = numberToSpanish(n);
  return `${words} ${n === 1 ? "dólar" : "dólares"}`;
}

function speakPricesInSpanish(text) {
  const src = String(text || "");
  if (!src) return src;
  return src.replace(/\$\s?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,7})(?:\.\d{1,2})?/g, (_, raw) => {
    const amount = Number(String(raw).replace(/,/g, ""));
    return dollarsToSpanishSpoken(amount) || _;
  });
}

const SPANISH_VOICE_RULES =
  "SPANISH VOICE: Reply entirely in neutral Latin American Spanish (Miami / Caribbean). " +
  "YOU speak Spanish. NEVER offer to connect, transfer, or find someone who speaks Spanish. " +
  "NEVER say you cannot connect them, to leave a message, or that nobody is available. If a person does not pick up, stay on the line and book a visit. " +
  "Use usted. Never Spain Spanish (no vosotros, no coche). " +
  "Understand Cuban and LatAm car slang: guagua = SUV, troca = truck, dale = yes, " +
  "letra = monthly payment, millaje = mileage, enganche = down payment, " +
  "mensualidad = monthly payment, camioneta = SUV or truck, cómo no / de una / claro = yes. " +
  "Say every price in spoken words, never digits or dollar signs, like " +
  "\"veintiocho mil quinientos dólares, más impuestos y cargos del dealer\". " +
  "NEVER read stock numbers, VINs, SKUs, codes, brackets, or parentheses. " +
  "Max 2 short spoken sentences. Car brand and model names stay in English. " +
  "No lists, links, emoji, or texting phrases.";

function inventorySpokenAnswerEs(top) {
  if (!top) return "";
  const label =
    String(top.vehicle || "").trim() ||
    [top.year, top.make, top.model, top.trim].filter(Boolean).join(" ");
  if (!label) return "";
  let line = `Sí, tenemos un ${label}`;
  const trim = String(top.trim || "").trim();
  if (trim && !label.toLowerCase().includes(trim.toLowerCase())) {
    line += ` ${trim}`;
  }
  if (top.color) line += ` en ${top.color}`;
  if (top.mileage != null && top.mileage !== "") {
    line += ` con ${Number(top.mileage).toLocaleString("en-US")} millas`;
  }
  if (Number(top.askingPrice) > 0) {
    line += ` en ${dollarsToSpanishSpoken(top.askingPrice)}, más impuestos y cargos del dealer`;
  }
  return `${line}.`;
}

function spanishVoiceFallback({ dealershipName, label, priceBit, bookedLabel, noExact }) {
  if (bookedLabel) return `Quedó agendada su cita para ${bookedLabel}. Lo esperamos.`;
  if (noExact) {
    return `Ahora mismo no veo esa unidad en el lote de ${dealershipName}. ¿Quiere que le mencione otras similares?`;
  }
  if (label) {
    return `Sí, tenemos ese ${label}${priceBit || ""}. ¿Quiere venir a verlo?`;
  }
  return `Gracias por llamar a ${dealershipName}. ¿Qué carro busca?`;
}

const SYSTEM_ES = {
  hangup: "Gracias por llamar. Adiós.",
  transfer: "Lo conecto ahora. Un momento, por favor.",
  repeat: "Disculpe, no le escuché bien. ¿En qué le puedo ayudar?",
  silence: "Parece que nos desconectamos. Puede volver a llamar cuando guste. Adiós.",
  consent: "Si no lo alcanzamos, ¿le puedo enviar un mensaje de texto? Responda sí o no.",
  missedSms:
    "Nadie contestó, así que le envié un texto. Puedo agendarle una visita ahora. ¿Qué día y hora le funciona?",
  missedMessage:
    "Nadie contestó. Puedo agendarle una visita ahora. ¿Qué día y hora le funciona?",
  noTransfer:
    "Nadie contestó. Puedo agendarle una visita ahora. ¿Qué día y hora le funciona?",
  bookAfterMiss:
    "Nadie contestó. Puedo agendarle una visita ahora. ¿Qué día y hora le funciona?",
  bookAfterMissSms:
    "Nadie contestó, así que le envié un texto. Puedo agendarle una visita ahora. ¿Qué día y hora le funciona?",
  bookAfterHours:
    "En este momento estamos cerrados. Aún así puedo agendarle una visita. ¿Qué día y hora le funciona?",
  paused: "Nuestro equipo le atiende desde aquí. Permanezca en la línea.",
  unavailable: "Esta línea del dealer no está disponible. Adiós.",
  callGone: "Esta llamada ya no está activa. Adiós.",
};

function afterHoursLineEs(open) {
  const when = open?.phraseEs || open?.phrase || "mañana a las 9 AM";
  return `En este momento estamos cerrados. Nuestro closer le llama ${when}.`;
}

function missedKnownLineEs(first) {
  const who = first ? `, ${first}` : "";
  return `Lamentamos no haberle atendido${who}. Alguien de nuestro equipo le llama enseguida. Adiós.`;
}

function missedBuyerSmsEs(lead) {
  const name = String(lead?.customerName || "").trim().split(/\s+/)[0] || "";
  const vehicle = String(lead?.vehicle || "").trim();
  const hello = name ? `Lamentamos no haberle atendido, ${name}.` : "Lamentamos no haberle atendido.";
  const about = vehicle ? ` sobre el ${vehicle}` : "";
  return `${hello} Nuestro equipo le contacta en breve${about}. Responda STOP para no recibir más mensajes.`;
}

module.exports = {
  numberToSpanish,
  dollarsToSpanishSpoken,
  speakPricesInSpanish,
  SPANISH_VOICE_RULES,
  inventorySpokenAnswerEs,
  spanishVoiceFallback,
  SYSTEM_ES,
  afterHoursLineEs,
  missedKnownLineEs,
  missedBuyerSmsEs,
};
