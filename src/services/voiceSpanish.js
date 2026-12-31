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

/** Feminine form for counting "millas": "nueve mil ochocientas millas", "veintiuna mil millas". */
function toFeminine(words) {
  return String(words || "")
    .replace(/ientos\b/g, "ientas")
    .replace(/\bveintiuno\b/g, "veintiuna")
    .replace(/\buno\b/g, "una")
    .replace(/\bun\b/g, "una");
}

function milesToSpanishSpoken(miles) {
  const n = Math.round(Number(miles));
  if (!(n >= 0)) return "";
  if (n === 1) return "una milla";
  return `${toFeminine(numberToSpanish(n))} millas`;
}

const ES_NUMBER_WORD_RE =
  /^(?:y|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|diec\p{L}+|veint\p{L}*|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|\p{L}+ient[oa]s|quinient[oa]s|mil)$/iu;

function speakMilesInSpanish(text) {
  const src = String(text || "");
  if (!src) return src;
  const digits = src.replace(/\b([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s+millas\b/gi, (_, raw) =>
    milesToSpanishSpoken(Number(String(raw).replace(/,/g, ""))) || _
  );
  // Spelled numbers right before "millas" must agree in gender ("ochocientos millas" → "ochocientas millas").
  return digits.replace(/((?:[\p{L}]+\s+){1,10})millas\b/giu, (match, lead) => {
    const words = lead.trim().split(/\s+/);
    let start = words.length;
    while (start > 0 && ES_NUMBER_WORD_RE.test(words[start - 1])) start -= 1;
    if (start === words.length) return match;
    const head = words.slice(0, start).join(" ");
    const number = toFeminine(words.slice(start).join(" "));
    return `${head ? `${head} ` : ""}${number} millas`;
  });
}

function speakPricesInSpanish(text) {
  const src = String(text || "");
  if (!src) return src;
  return src.replace(/\$\s?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,7})(?:\.\d{1,2})?/g, (_, raw) => {
    const amount = Number(String(raw).replace(/,/g, ""));
    return dollarsToSpanishSpoken(amount) || _;
  });
}

const ES_VALUES = {
  un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17,
  dieciocho: 18, diecinueve: 19, veinte: 20, veintiun: 21, veintiuno: 21, veintiuna: 21, veintidos: 22,
  veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28,
  veintinueve: 29, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80,
  noventa: 90, cien: 100, ciento: 100, doscientos: 200, doscientas: 200, trescientos: 300,
  trescientas: 300, cuatrocientos: 400, cuatrocientas: 400, quinientos: 500, quinientas: 500,
  seiscientos: 600, seiscientas: 600, setecientos: 700, setecientas: 700, ochocientos: 800,
  ochocientas: 800, novecientos: 900, novecientas: 900,
};
const EN_VALUES = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90,
};

function foldAccents(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** "cuarenta y dos mil quinientos" → 42500; "forty-two thousand five hundred" → 42500; null if not a number. */
function wordsToNumber(phrase) {
  const words = foldAccents(phrase).replace(/-/g, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  let total = 0;
  let current = 0;
  let seen = false;
  for (const w of words) {
    if (w === "y" || w === "and") continue;
    if (w === "mil" || w === "thousand") {
      total += (current || 1) * 1000;
      current = 0;
      seen = true;
    } else if (w === "hundred") {
      current = (current || 1) * 100;
      seen = true;
    } else if (ES_VALUES[w] != null) {
      current += ES_VALUES[w];
      seen = true;
    } else if (EN_VALUES[w] != null) {
      current += EN_VALUES[w];
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

const SPELLED_NUMBER_WORD =
  "(?:y|and|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|diec\\p{L}+|veint\\p{L}*|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|\\p{L}+ient[oa]s|quinient[oa]s|mil|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)";
const SPELLED_PRICE_RE = new RegExp(
  `((?:${SPELLED_NUMBER_WORD}[\\s-]+){1,12})(d[oó]lares|dollars|bucks)\\b`,
  "giu"
);

/** Spelled-out prices back to "$42,500" so the price-floor guard can check them. */
function spelledPricesToDigits(text) {
  const mixed = String(text || "").replace(
    /(?:\$\s?)?\b(\d{1,3}(?:\.\d+)?)\s*(?:mil|thousand)\s+(?:d[oó]lares|dollars|bucks)\b/giu,
    (_, n) => `$${Math.round(Number(n) * 1000).toLocaleString("en-US")}`
  );
  return mixed.replace(SPELLED_PRICE_RE, (match, phrase) => {
    const amount = wordsToNumber(phrase);
    if (!(amount >= 1000)) return match;
    return `$${amount.toLocaleString("en-US")}`;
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
  "Write every price with digits and a dollar sign, like \"$28,500, más impuestos y cargos del dealer\" " +
  "(the phone system speaks it in Spanish). Say \"precio final\" for an out-the-door price, never \"fuera de la puerta\". " +
  "Only state vehicle facts from MATCHED INVENTORY (year, make, model, trim, color, miles, price). Never claim warranty, owner count, accident history, or that a used car is new; say our team will confirm it. " +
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
    line += ` con ${milesToSpanishSpoken(top.mileage)}`;
  }
  if (Number(top.askingPrice) > 0) {
    line += ` en $${Math.round(Number(top.askingPrice)).toLocaleString("en-US")}, más impuestos y cargos del dealer`;
  }
  return `${line}.`;
}

function spanishVoiceFallback({ dealershipName, label, priceBit, bookedLabel, noExact }) {
  if (bookedLabel) return `Quedó agendada su cita para ${bookedLabel}. Le esperamos.`;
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
    "En este momento estamos cerrados. Nuestro equipo le llamará cuando abramos. ¿Le ayudo con algo más?",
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
  milesToSpanishSpoken,
  speakMilesInSpanish,
  speakPricesInSpanish,
  spelledPricesToDigits,
  wordsToNumber,
  SPANISH_VOICE_RULES,
  inventorySpokenAnswerEs,
  spanishVoiceFallback,
  SYSTEM_ES,
  afterHoursLineEs,
  missedKnownLineEs,
  missedBuyerSmsEs,
};
