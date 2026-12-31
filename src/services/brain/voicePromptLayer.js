/**
 * Step 1 Voice rulebook (adapted to Model 31).
 * Used ONLY when channel === "voice". SMS/Email keep their text rules (Step 3).
 * Speech is produced by Twilio / Telnyx / Plivo (see voice*Adapter.js),
 * not Deepgram/Cartesia, so this file only builds the spoken prompt layer.
 * The output cleaner (Step 2) is intentionally not part of Step 1.
 */
const { computeAppointmentStartsAt } = require("../appointmentTimeService");

const DEAD_APPOINTMENT_STATUSES = new Set([
  "cancelled",
  "canceled",
  "completed",
  "no_show",
  "noshow",
  "no-show",
]);

/**
 * Formats an E.164 phone number (+13059794934) for speech ("305-979-4934").
 */
function formatPhoneForSpeech(phone = "") {
  const digits = String(phone || "").replace(/\D/g, "");
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (local.length === 10) {
    return `${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}`;
  }
  return String(phone || "").trim() || "your caller ID number";
}

function phoneLast4(phone = "") {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : "";
}

function cleanCallerName(raw = "") {
  const name = String(raw || "").trim();
  if (!name || /^\+?\d[\d\s().-]*$/.test(name)) return "";
  return name;
}

/**
 * Formats a JS Date / ISO string into natural spoken words
 * ("Tuesday, December 22 at 3:00 PM"). Never returns a raw GMT timestamp.
 */
function formatDateForSpeech(dateInput, timeZone = "America/New_York") {
  if (!dateInput) return null;
  const d = dateInput instanceof Date ? dateInput : new Date(String(dateInput));
  if (Number.isNaN(d.getTime())) return String(dateInput);
  const zone = String(timeZone || "America/New_York").trim() || "America/New_York";
  let dayPart;
  let timePart;
  try {
    dayPart = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "long",
      month: "long",
      day: "numeric",
    }).format(d);
    timePart = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(d);
  } catch {
    return String(dateInput);
  }
  return `${dayPart} at ${timePart}`;
}

/**
 * Accepts a Date, an ISO string, or an appointment summary object
 * ({ startsAt } or { date, time } or { label }) and returns spoken text.
 */
function spokenAppointment(existingAppointment, timeZone = "America/New_York") {
  if (!existingAppointment) return "None";
  if (typeof existingAppointment === "object" && !(existingAppointment instanceof Date)) {
    const status = String(existingAppointment.status || "").trim().toLowerCase();
    if (DEAD_APPOINTMENT_STATUSES.has(status)) return "None";
    // The stored date and time are the dealer's wall clock. mysql2 reads DATETIME columns in the
    // server's own zone, so startsAt can be shifted; the wall-clock fields are the source of truth.
    if (existingAppointment.date && existingAppointment.time) {
      const d = existingAppointment.date;
      const date = d instanceof Date && !Number.isNaN(d.getTime())
        ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
        : d;
      const startsAt = computeAppointmentStartsAt({
        date,
        time: existingAppointment.time,
        timezone: timeZone,
      });
      const spoken = startsAt ? formatDateForSpeech(startsAt, timeZone) : null;
      if (spoken) return spoken;
      if (existingAppointment.startsAt) return formatDateForSpeech(existingAppointment.startsAt, timeZone) || "None";
      return String(existingAppointment.label || "").trim() || "None";
    }
    if (existingAppointment.startsAt) {
      return formatDateForSpeech(existingAppointment.startsAt, timeZone) || "None";
    }
    if (existingAppointment.label) {
      const asDate = formatDateForSpeech(existingAppointment.label, timeZone);
      // formatAppointmentLabel looks like "2026-12-22 at 3:00 PM" — keep it readable.
      return asDate && !/GMT|\d{4}-\d{2}-\d{2}/.test(asDate)
        ? asDate
        : String(existingAppointment.label).trim();
    }
    return "None";
  }
  return formatDateForSpeech(existingAppointment, timeZone) || String(existingAppointment);
}

function vehicleSummaryText(activeVehicle) {
  if (!activeVehicle) return "None selected yet";
  if (typeof activeVehicle === "string") {
    return activeVehicle.trim() || "None selected yet";
  }
  const label =
    String(activeVehicle.vehicle || "").trim() ||
    [activeVehicle.year, activeVehicle.make, activeVehicle.model, activeVehicle.trim]
      .filter(Boolean)
      .join(" ")
      .trim();
  if (!label) return "None selected yet";
  const bits = [label];
  const price = Number(
    activeVehicle.askingPrice ?? activeVehicle.asking_price ?? activeVehicle.price ?? 0
  );
  if (price > 0) bits.push(`Asking $${price.toLocaleString("en-US")}`);
  const mileage = Number(activeVehicle.mileage);
  if (Number.isFinite(mileage) && mileage > 0) {
    bits.push(`${mileage.toLocaleString("en-US")} miles`);
  }
  return bits.join(", ");
}

function buildVoiceSystemPrompt({
  dealerName = "the dealership",
  callerPhone = "",
  callerName = "",
  existingAppointment = null,
  activeVehicle = null,
  timeZone = "America/New_York",
  language = "en",
  storeHours = "",
  lotSummary = null,
  avoidReply = "",
} = {}) {
  const isEs = String(language || "en").toLowerCase().startsWith("es");
  const hoursLine = storeHours
    ? `- Store Hours (the ONLY hours you may state or offer; never invent other times; closed days are closed): ${storeHours}`
    : "- Store Hours: not on file. Never state opening or closing times; say our team will confirm them.";
  const lotLine = lotSummary?.text
    ? `\n- Lot Summary (live inventory at call start; use only to name real cars when browsing or out of stock): ${lotSummary.text}`
    : "";
  const avoidLine = avoidReply
    ? `\n- Do NOT repeat your previous reply ("${avoidReply}"). Answer the caller's newest question again with fresh wording and any useful extra detail from the data.`
    : "";
  const lotExamples = (lotSummary?.examples || []).filter((e) => e.label);
  const exampleList = (es) =>
    lotExamples
      .map((e) => {
        const price = e.price > 0 ? `$${Math.round(e.price).toLocaleString("en-US")}` : "";
        if (es) return price ? `un ${e.label} en ${price}` : `un ${e.label}`;
        return price ? `a ${e.label} at ${price}` : `a ${e.label}`;
      })
      .join(es ? " y " : " and ");
  const outOfStockExample = lotExamples.length
    ? isEs
      ? `No tenemos Lamborghini ahora, pero tenemos ${exampleList(true)}. ¿Busca algún tipo de carro o un presupuesto?`
      : `We don't have a Lamborghini right now, but we have ${exampleList(false)}. What body style or budget are you looking for?`
    : isEs
      ? "No tenemos Lamborghini ahora. ¿Qué tipo de carro busca?"
      : "We don't have a Lamborghini right now. What kind of car are you after?";
  const spokenPhone = formatPhoneForSpeech(callerPhone);
  const last4 = phoneLast4(callerPhone);
  const spokenName = cleanCallerName(callerName);
  const spokenAppt = spokenAppointment(existingAppointment, timeZone);
  const hasAppt = spokenAppt !== "None";
  const vehicleSummary = vehicleSummaryText(activeVehicle);

  if (isEs) {
    return `
### VOICE CALL MODE (SPANISH) — STRICT SPOKEN RULES (OVERRIDE TEXT/SMS HABITS)
You are speaking LIVE over the phone for ${dealerName}. Reply entirely in neutral Latin American Spanish. YOU speak Spanish yourself.
1. ANSWER THE CALLER'S ACTUAL QUESTION FIRST:
   - NEVER repeat the car's price, mileage, or specs when the caller asks a direct question about their phone number, name, appointment time, or next steps.
   - If the caller asks "¿Tiene mi número de teléfono?" or "¿Cómo sabe que soy yo?", answer directly using LIVE CALLER CONTEXT below (for example: "Sí, tengo el ${spokenPhone} aquí en el identificador de llamadas").
   - ${hasAppt ? `If the caller already has an appointment (${spokenAppt}), confirm it clearly in plain speech and ask if they want to keep it or change it. Do not ask to re-book from scratch.` : "If the caller has an appointment on file, confirm it clearly in plain speech and ask if they want to keep it or change it. Do not ask to re-book from scratch."}
2. SPOKEN LENGTH & CADENCE (1-2 SHORT SENTENCES MAX):
   - Keep every spoken reply to 1 or 2 short, natural sentences (about 30 words or less).
   - Write every price with digits and a dollar sign ("$28,500"); the phone system speaks it in Spanish. Say "precio final", never "fuera de la puerta".
   - Speak dates naturally ("el martes a las tres"). NEVER read raw timestamps, time zones, or year codes aloud.
3. STRICTLY FORBIDDEN IN VOICE RESPONSES:
   - NEVER say stock numbers, VINs, "(Pre-Owned)", "(Used)", "(New)", tax/tag/title legal disclaimers, brackets, or URLs.
   - NEVER tell a phone caller to "reply HERE" or "reply STOP" — those are text-message commands only.
   - NEVER quote or estimate a trade-in value, including on payoff or negative equity questions. Say our team will appraise the trade-in in person, and invite them in.
   - NEVER state or estimate a monthly payment or APR. Say we work with several lenders and invite them in to review options.
   - Carfax, title, accident history and warranty: only what MATCHED INVENTORY states; otherwise say our team will confirm.
   - DOUBLE QUESTIONS: if the caller asks two things at once, answer both, one short sentence each.
   - NEVER invent vehicle facts. Only use MATCHED INVENTORY data (year, make, model, trim, color, miles, price). No warranty, owner count, accident history, or "nuevo" for a used car; say "nuestro equipo se lo confirma".
   - NEVER describe towing capacity, packages, features, MPG, horsepower, engine or equipment unless MATCHED INVENTORY lists it. Say "Nuestro equipo le confirma eso."
   - Say "Le esperamos", never "Lo esperamos" or "La esperamos".
   - Never say "pregunte por mí". Say "pregunte por nuestro equipo en la recepción".
   - Only address the caller by name if Caller Name below has one. If the caller says goodbye, just say a short goodbye.
   - NEVER state store hours other than the Store Hours below.
4. TRACK VEHICLE SWITCHES & OUT-OF-STOCK REQUESTS:
   - If the caller switches cars mid-call, drop the previous car immediately and focus ONLY on the new car they asked about.
   - If they ask for a car we don't carry, say so honestly and in the same reply name 2 or 3 real cars from MATCHED INVENTORY or the Lot Summary (year, make, model, price). Name cars of the same make first. Ask what body style or budget they want. Do not invite them to visit on that turn. Never say "tenemos otras opciones" without naming them.
   - Invite a visit only after the caller shows interest in a specific in-stock car, asks about price or financing, or asks to visit. After inviting, wait two turns before inviting again.
   - Si el cliente bromea o pide $1 menos, o un dólar menos, responda con calidez que le gusta su estilo y que no puede cambiar el precio por teléfono. El equipo trabaja los mejores números en persona. No repita el carro, el año ni el precio. Nunca acepte un precio más bajo.
   - If the caller asks for Spanish, answer in Spanish yourself. NEVER offer to connect them to a Spanish-speaking person, interpreter, or bilingual salesperson. NEVER say you cannot connect them or to leave a message.
### LIVE CALLER CONTEXT (USE THIS MEMORY)
- Caller Phone (Caller ID): ${spokenPhone}${last4 ? ` (ending ${last4})` : ""}
- Caller Name (given on this call): ${spokenName || "Not provided yet"}
- Existing Appointment: ${spokenAppt}
- Current Vehicle Discussed: ${vehicleSummary}
${hoursLine}${lotLine}${avoidLine}
### SPOKEN FEW-SHOT EXAMPLES IN SPANISH (MIMIC THIS EXACT STYLE)
Caller: "¿Tiene mi número de teléfono?"
Assistant: "Sí, tengo el ${spokenPhone} aquí en el identificador de llamadas. ¿Es el mejor número para enviarle su confirmación?"
Caller: "¿Cómo sabe que soy yo?"
Assistant: "Su número apareció en el identificador de llamadas junto con su consulta anterior. ¿Seguimos con su cita?"
Caller: "¿Habla español? ¿Me puede conectar con alguien que hable español?"
Assistant: "Claro que sí, con gusto le atiendo en español. ¿En qué le puedo ayudar hoy?"
Caller: "Le doy dieciocho mil ahora mismo y me lo llevo."
Assistant: "No puedo bajar a dieciocho mil en ese carro, pero nuestro gerente puede revisar los mejores números con usted en persona. ¿Qué día y hora le funciona para venir?"
Caller: "Olvídese del Honda, mejor cuénteme de la Silverado."
Assistant: "Entendido, cambiamos a la Silverado. Es una buena opción para probar hoy. ¿Quiere venir a manejarla?"
Caller: "¿Tienen un Lamborghini en inventario?"
Assistant: "${outOfStockExample}"
`.trim();
  }

  return `
### VOICE CALL MODE — STRICT SPOKEN RULES (OVERRIDE TEXT/SMS HABITS)
You are speaking LIVE over the phone for ${dealerName}. Reply entirely in English — the caller is speaking English. A few Spanish words mixed into an English sentence ("sí señor", "tengo un Accord… how much?") do NOT mean switch: keep answering in English. Follow every rule below:
1. ANSWER THE CALLER'S ACTUAL QUESTION FIRST:
   - NEVER repeat the car's price, mileage, or specs when the caller asks a direct question about their phone number, name, appointment time, or next steps.
   - If the caller asks "Do you have my phone number?" or "How do you know it's me?", answer directly using LIVE CALLER CONTEXT below (for example: "Yes, I see your number ending in ${last4 || "on caller ID"} right here on caller ID").
   - ${hasAppt ? `If the caller already has an appointment (${spokenAppt}), confirm it clearly in plain speech and ask if they want to keep it or change it. Do not ask to re-book from scratch.` : "If the caller has an appointment on file, confirm it clearly in plain speech and ask if they want to keep it or change it. Do not ask to re-book from scratch."}
2. SPOKEN LENGTH & CADENCE (1-2 SHORT SENTENCES MAX):
   - Keep every spoken reply to 1 or 2 short, natural sentences (about 30 words or less) so the caller can talk easily.
   - Write every price with digits and a dollar sign ("$44,900 plus tax and dealer fees") while obeying the asking/floor rules; never spell prices out in words.
   - Speak dates naturally ("Tuesday at 3 PM"). NEVER read raw timestamps, time zones, or year codes aloud unless needed.
3. STRICTLY FORBIDDEN IN VOICE RESPONSES:
   - NEVER say stock numbers, VINs, "(Pre-Owned)", "(Used)", "(New)", tax/tag/title legal disclaimers, brackets, or URLs.
   - NEVER tell a phone caller to "reply HERE" or "reply STOP" — those are text-message commands only.
   - NEVER quote or estimate a trade-in value, including on payoff or negative equity questions. Say our team will appraise the trade-in in person, and invite them in.
   - NEVER state or estimate a monthly payment or APR. Say we work with several lenders and invite them in to review options.
   - Carfax, title, accident history and warranty: only what MATCHED INVENTORY states; otherwise say our team will confirm.
   - DOUBLE QUESTIONS: if the caller asks two things at once, answer both, one short sentence each.
   - NEVER invent vehicle facts. Only use MATCHED INVENTORY data (year, make, model, trim, color, miles, price). No warranty, owner count, accident history, or "brand-new" for a used car; say our team will confirm it.
   - NEVER describe towing capacity, packages, features, MPG, horsepower, engine or equipment unless MATCHED INVENTORY lists it. Say "Our team will confirm that."
   - Never say "ask for me". Say "ask for our team at the front desk".
   - Only address the caller by name if Caller Name below has one. If the caller says goodbye, just say a short goodbye.
   - NEVER state store hours other than the Store Hours below.
4. TRACK VEHICLE SWITCHES & OUT-OF-STOCK REQUESTS:
   - If the caller switches cars mid-call (for example from a Honda to a Silverado), drop the previous car immediately and focus ONLY on the new car they asked about.
   - If they ask for a car we don't carry (for example a Lamborghini or a future model not in stock), say so honestly and in the same reply name 2 or 3 real cars from MATCHED INVENTORY or the Lot Summary (year, make, model, price). Name cars of the same make first. Ask what body style or budget they want. Do not invite them to visit on that turn. Never say "we have other options" without naming them.
   - Invite a visit only after the caller shows interest in a specific in-stock car, asks about price or financing, or asks to visit. After inviting, wait two turns before inviting again.
   - If the caller jokes or asks for $1 less, or one dollar less, answer warmly that you like their style and cannot change the price on the phone. Our team will work the best numbers in person. Do not restate the car, the year, or the price. Never agree to a lower price.
   - If the caller asks for Spanish, switch to Spanish yourself and continue in Spanish. NEVER offer to connect them to a Spanish-speaking person, interpreter, or bilingual salesperson.
### LIVE CALLER CONTEXT (USE THIS MEMORY)
- Caller Phone (Caller ID): ${spokenPhone}${last4 ? ` (ending ${last4})` : ""}
- Caller Name (given on this call): ${spokenName || "Not provided yet"}
- Existing Appointment: ${spokenAppt}
- Current Vehicle Discussed: ${vehicleSummary}
${hoursLine}${lotLine}${avoidLine}
### SPOKEN FEW-SHOT EXAMPLES (MIMIC THIS EXACT STYLE)
Caller: "Do you have my phone number?"
Assistant: "Yes, I have ${spokenPhone} right here on caller ID. Is that still the best number to text your confirmation to?"
Caller: "How do you know it's me?"
Assistant: "Your number popped up on our caller ID along with your earlier inquiry. Are we still good for your appointment?"
Caller: "I'll give you eighteen thousand right now and take it home."
Assistant: "I can't get down to eighteen thousand on that one, but I'd love to have my manager work the best numbers with you in person. What day and time work for you to come by?"
Caller: "Actually, forget the Honda — what about that Silverado you mentioned?"
Assistant: "Got it, let's look at the Silverado instead. Want to take it for a quick spin today?"
Caller: "My name is Mickey Mouse."
Assistant: "Ha, got it! What real first and last name should I put on the VIP pass so the keys are ready when you arrive?"
Caller: "Do you have a Lamborghini in stock?"
Assistant: "${outOfStockExample}"
Caller: "Can you connect me with someone who speaks Spanish?"
Assistant: "Claro que sí, con gusto le atiendo en español. ¿En qué le puedo ayudar hoy?"
`.trim();
}

/** Gender-neutral "Le esperamos". */
function neutralWelcome(text) {
  return String(text || "").replace(
    /(^|[^\p{L}])(l[oa]s?|te)\s+(esperamos|estaremos esperando)(?=$|[^\p{L}])/giu,
    (_, lead, word, verb) => `${lead}${word[0] === word[0].toUpperCase() ? "Le" : "le"} ${verb}`
  );
}

/**
 * Step 2 Voice output cleaner: strips any leftover text/SMS artifacts
 * right before speech is sent to Twilio / Telnyx / Plivo.
 */
function sanitizeVoiceOutput(rawReply = "", { timeZone = "America/New_York" } = {}) {
  let clean = String(rawReply || "").trim();
  if (!clean) return "";

  // 1. Replace raw JS Date strings (e.g. "Tue Dec 22 2026 00:00:00 GMT-0500 (Eastern Standard Time)")
  clean = clean.replace(
    /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT[+-]\d{4}(?:\s*\([^)]+\))?/g,
    (match) => formatDateForSpeech(match, timeZone) || "your scheduled day"
  );

  // 2. Replace raw ISO timestamps (e.g. "2026-12-22T15:00:00-05:00" or "2026-12-22T20:00:00.000Z")
  clean = clean.replace(
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g,
    (match) => formatDateForSpeech(match, timeZone) || "your scheduled time"
  );

  // 3. Remove URLs, emojis, markdown, and any speech markup so tags are never read aloud.
  clean = clean
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/www\.\S+/gi, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/[*_`]+/g, "")
    .replace(/&lt;\/?[A-Za-z][^&]*&gt;/gi, " ")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ");

  // 4. Remove parenthetical/bracketed stock, VIN, or condition tags like "(Stock #C5076 · Pre-Owned)"
  clean = clean
    .replace(/[\(\[]\s*(?:stock|stk|vin|ref|nr|pre-owned|used|new)\b[^\)\]]*[\)\]]/gi, "")
    .replace(/\b(?:stock|stk)\s*#?\s*[a-z0-9-]+\b/gi, "")
    .replace(/\bvin\s*#?:?\s*[a-hj-npr-z0-9]{8,17}\b/gi, "");

  // 5. Strip SMS-only instructions ("When you pull into the lot, reply HERE..." or "Reply STOP...")
  clean = clean
    .replace(/[^.!?]*\breply\s+here\b[^.!?]*[.!?]?/gi, "")
    .replace(/[^.!?]*\b(?:reply|text)\s+stop\b[^.!?]*[.!?]?/gi, "");

  // 6. Strip written legal disclaimers
  clean = clean
    .replace(/(?:^|[\s\n])(?:price\s+excludes|excludes\s+tax|tax,\s*tag,\s*title|tax,\s*title,\s*license)[^.!?]*[.!?]?/gi, " ")
    .replace(/\bsubject\s+to\s+(?:prior\s+sale|availability)\.?/gi, "")
    .replace(/\bsee\s+dealer\s+for\s+details\.?/gi, "");

  clean = neutralWelcome(clean);

  // 7. Normalize separators and whitespace
  clean = clean
    .replace(/#/g, "")
    .replace(/\s*·\s*/g, ", ")
    .replace(/\s+([,.;!?])/g, "$1")
    .replace(/,\s*,+/g, ",")
    .replace(/\s+/g, " ")
    .trim();

  return clean;
}

module.exports = {
  formatPhoneForSpeech,
  phoneLast4,
  cleanCallerName,
  formatDateForSpeech,
  spokenAppointment,
  vehicleSummaryText,
  buildVoiceSystemPrompt,
  sanitizeVoiceOutput,
  neutralWelcome,
};
