/**
 * Final touches on a spoken reply: no repeated or broken sentences, no names the caller
 * never gave, no pretending to be a person at the store, and a short goodbye.
 */
const { tokenize, namesSomeCar } = require("./brain/inventoryMatchService");

function fold(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

const sentencesOf = (text) => String(text || "").split(/(?<=[.!?])\s+/).filter(Boolean);
const keyOf = (s) => fold(s).replace(/[^a-z0-9]+/g, " ").trim();

function dropRepeatedSentences(text) {
  const seen = new Set();
  const parts = sentencesOf(text);
  const kept = parts.filter((s) => {
    const k = keyOf(s);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return kept.length === parts.length ? String(text || "") : kept.join(" ");
}

const VERB_RE =
  /\b(is|are|was|were|has|have|had|costs?|comes?|sits?|runs?|looks?|seems?|offers?|includes?|can|could|will|would|should|may|might|does|do|did|goes|gets?|makes?|needs?|es|esta|tiene|cuesta|viene|ofrece|puede|queda|trae|cuenta)\b|'s\b/i;

/** "The 2020 Toyota Corolla with 46,200 miles." → "The 2020 Toyota Corolla has 46,200 miles." */
function fixFragment(sentence) {
  const m = String(sentence).match(/^((?:The|El|La)\s+(?:19|20)\d{2}\s+[^,.$]+?)\s+(with|at|con|en)\s+(.+)$/);
  if (!m || VERB_RE.test(fold(m[1])) || VERB_RE.test(fold(m[3]))) return sentence;
  const [, car, prep, rest] = m;
  if (/^(with|con)$/i.test(prep)) {
    const es = prep.toLowerCase() === "con";
    const both = rest.match(/^(.+?)\s+(?:at|en)\s+(\$.+)$/);
    if (both) return es ? `${car} tiene ${both[1]} y cuesta ${both[2]}` : `${car} has ${both[1]} and is ${both[2]}`;
    return `${car} ${es ? "tiene" : "has"} ${rest}`;
  }
  if (!/^\$/.test(rest)) return sentence;
  return `${car} ${prep.toLowerCase() === "en" ? "cuesta" : "is"} ${rest}`;
}

function fixFragments(text) {
  const parts = sentencesOf(text);
  const fixed = parts.map(fixFragment);
  return fixed.some((s, i) => s !== parts[i]) ? fixed.join(" ") : String(text || "");
}

const FRONT_DESK_EN = "ask for our team at the front desk";
const FRONT_DESK_ES = "pregunte por nuestro equipo en la recepción";

function noPersonalHost(text, lang = "en") {
  const src = String(text || "");
  const en = /\b(?:(?:just|simply|please)\s+)?(?:ask for|look for|find|meet|come see|see|check in with)\s+me\b(?:\s+(?:when|once|as soon as)\s+you\s+(?:arrive|get here|get there|come in|come by))?/i;
  const es = /\b(?:pregunte|pregunta|busque|busca)\s+(?:por\s+)?m[ií](?=$|[^\p{L}])(?:\s+cuando\s+llegue)?/iu;
  if (!en.test(src) && !es.test(src)) return src;
  return sentencesOf(src).map((s) => {
    if (en.test(s)) return `Just ${FRONT_DESK_EN} when you arrive.`;
    if (es.test(s)) return `${FRONT_DESK_ES[0].toUpperCase()}${FRONT_DESK_ES.slice(1)} cuando llegue.`;
    return s;
  }).join(" ") || (lang === "es" ? FRONT_DESK_ES : FRONT_DESK_EN);
}

const NOT_NAMES = new Set((
  "i i'm i'll i've i'd monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december " +
  "lunes martes miercoles jueves viernes sabado domingo enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre " +
  "miami florida english spanish espanol ingles sir ma'am madam friend buddy folks everyone team thanks thank yes no sure okay ok great perfect " +
  "senor senora amigo bro man sir am pm today tomorrow hoy manana drive us auto sales " +
  "actually well honestly unfortunately fortunately however also otherwise meanwhile instead first second finally next then now " +
  "sorry please alright anyway anyways besides additionally overall basically currently usually typically hopefully luckily " +
  "absolutely definitely certainly exactly correct right understood noted awesome excellent wonderful amazing fantastic nice cool " +
  "of course sounds good got it no problem my pleasure you're welcome welcome congratulations oh ah hmm um uh yeah yep nope " +
  "bueno claro perfecto excelente entendido listo gracias hola adios vale dale oiga mire disculpe perdon lamentablemente " +
  "ademas entonces ahora luego despues primero finalmente igualmente correcto exacto genial increible"
).split(" "));

const NAME_TOKEN = "\\p{Lu}[\\p{Ll}'’-]+(?:\\s+\\p{Lu}[\\p{Ll}'’-]+)?";
const VOCATIVE_RES = [
  new RegExp(`(^|[.!?]\\s+|¡|:\\s+)((?:Thanks|Thank you|Hi|Hello|Hey|Perfect|Great|Got it|Sure|Of course|Absolutely|Welcome|Goodbye|Bye|Gracias|Hola|Perfecto|Claro|Entendido|Listo|Excelente|Adi[oó]s),?\\s+)(${NAME_TOKEN})(?=\\s*[,.!?])`, "gu"),
  new RegExp(`,\\s+(${NAME_TOKEN})(?=\\s*[.!?])`, "gu"),
  new RegExp(`(^|[.!?]\\s+|:\\s+)(${NAME_TOKEN}),\\s+(?=(?:you|your|we|i|thanks|thank|usted|su|gracias)\\b)`, "gu"),
];

function unknownName(name, known) {
  const words = fold(name).split(/\s+/);
  if (words.some((w) => NOT_NAMES.has(w))) return false;
  if (namesSomeCar(tokenize(name))) return false;
  return !words.every((w) => known.has(w));
}

/** Remove a name used to address the caller when the caller never said it on this call. */
function dropUnknownNames(text, callerLines = []) {
  const known = new Set(fold(callerLines.join(" ")).match(/[a-z'-]+/g) || []);
  let out = String(text || "");
  out = out.replace(VOCATIVE_RES[0], (all, lead, greet, name) =>
    unknownName(name, known) ? `${lead}${greet.replace(/,?\s+$/, "")}` : all);
  out = out.replace(VOCATIVE_RES[1], (all, name) => (unknownName(name, known) ? "" : all));
  out = out.replace(VOCATIVE_RES[2], (all, lead, name, offset, whole) => (unknownName(name, known) ? `${lead}\u0000` : all));
  return out.replace(/\u0000(\p{L})/gu, (_, c) => c.toUpperCase());
}

const GOODBYE_RE =
  /\b(?:good ?bye|bye(?: bye)?|have a (?:great|good|nice|wonderful|lovely|blessed) (?:day|night|evening|afternoon|weekend|one)|take care(?! of)|talk (?:to you )?(?:later|soon)|adios|hasta luego|hasta pronto|que tenga (?:un )?(?:buen|excelente|lindo|bonito) dia|que le vaya bien|cuidate|cuidese)\b/;
const SEE_YOU_RE = /\b(?:see you (?:then|later|soon|there|tomorrow|on \w+|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|nos vemos)\b/;
const FOLLOW_ON_RE =
  /\?|¿|\b(?:but|wait|hold on|actually|one more|also|before i go|can you|could you|what|how|when|where|pero|espera|una cosa|tambien)\b/;

/** The caller is ending the call. */
function isGoodbye(text) {
  const src = fold(text);
  if (!GOODBYE_RE.test(src) || FOLLOW_ON_RE.test(src) || /\d/.test(src)) return false;
  return src.split(/\s+/).filter(Boolean).length <= 20;
}

/** Thanks or a closing remark with no new question. */
function isClosing(text) {
  const src = fold(text);
  if (isGoodbye(text)) return true;
  if (FOLLOW_ON_RE.test(src) || /\d/.test(src)) return false;
  return (SEE_YOU_RE.test(src) || /\b(thanks|thank you|appreciate|gracias|agradezco)\b/.test(src)) &&
    src.split(/\s+/).filter(Boolean).length <= 14;
}

function goodbyeLine(lang = "en") {
  return lang === "es" ? "Gracias por llamar. ¡Que tenga un buen día!" : "Thanks for calling. Have a great day!";
}

function polishReply(text, { lang = "en", callerLines = null } = {}) {
  let out = String(text || "").trim();
  if (!out) return out;
  out = noPersonalHost(out, lang);
  if (callerLines) out = dropUnknownNames(out, callerLines);
  out = fixFragments(out);
  return dropRepeatedSentences(out);
}

module.exports = {
  polishReply,
  dropRepeatedSentences,
  fixFragments,
  noPersonalHost,
  dropUnknownNames,
  isGoodbye,
  isClosing,
  goodbyeLine,
};
