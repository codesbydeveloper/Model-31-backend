/**
 * Phone pronunciation only. The saved reply keeps normal writing such as
 * "F-150" and "$44,900". The carrier speech line uses the spoken forms.
 */
const { speakPricesInSpanish } = require("./voiceSpanish");

const ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

const MODEL_SPEECH = [
  [/\bRAV[-\s]?4\b/gi, "Rav Four"],
  [/\bF[-\s]?150\b/gi, "F one fifty"],
  [/\bCR[-\s]?V\b/gi, "C R V"],
  [/\bXLT\b/gi, "X L T"],
];

const MODEL_WRITTEN = [
  [/\bRav Four\b/gi, "RAV4"],
  [/\bF one fifty\b/gi, "F-150"],
  [/\bC R V\b/gi, "CR-V"],
  [/\bX L T\b/gi, "XLT"],
];

function under100(n) {
  if (n < 20) return ONES[n];
  const tens = TENS[Math.floor(n / 10)];
  const rest = n % 10;
  return rest ? `${tens}-${ONES[rest]}` : tens;
}

function under1000(n) {
  if (n < 100) return under100(n);
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const head = `${ONES[hundreds]} hundred`;
  return rest ? `${head} ${under100(rest)}` : head;
}

function numberToEnglish(raw) {
  const n = Math.round(Math.abs(Number(raw) || 0));
  if (n < 1000) return under1000(n);
  if (n < 1e6) {
    const thousands = Math.floor(n / 1000);
    const rest = n % 1000;
    const head = `${under1000(thousands)} thousand`;
    return rest ? `${head} ${under1000(rest)}` : head;
  }
  const millions = Math.floor(n / 1e6);
  const rest = n % 1e6;
  const head = `${numberToEnglish(millions)} million`;
  return rest ? `${head} ${numberToEnglish(rest)}` : head;
}

function dollarsToEnglishSpoken(amount, cents = 0) {
  const n = Math.round(Number(amount) || 0);
  const c = Math.round(Number(cents) || 0);
  if (n < 0) return "";
  const dollars = n === 1 ? "one dollar" : `${numberToEnglish(n)} dollars`;
  if (!c) return dollars;
  const centWords = c === 1 ? "one cent" : `${numberToEnglish(c)} cents`;
  return `${dollars} and ${centWords}`;
}

function speakModels(text) {
  return MODEL_SPEECH.reduce((line, [re, spoken]) => line.replace(re, spoken), String(text || ""));
}

function speakEnglishPrices(text) {
  return String(text || "")
    .replace(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?/g, (_, raw, cents) => {
      const amount = Number(String(raw).replace(/,/g, ""));
      return dollarsToEnglishSpoken(amount, cents && cents !== "00" ? Number(cents) : 0) || _;
    })
    .replace(/\b(\d{1,3}(?:,\d{3})+)\s+dollars\b/gi, (_, raw) => {
      const amount = Number(String(raw).replace(/,/g, ""));
      return dollarsToEnglishSpoken(amount) || _;
    });
}

function pronounceForSpeech(text, language = "en") {
  const spoken = speakModels(text);
  const lang = String(language || "en").toLowerCase();
  if (lang === "es" || lang.startsWith("es-")) return speakPricesInSpanish(spoken);
  return speakEnglishPrices(spoken);
}

const EN_VALUE = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

function englishPhraseValue(words) {
  let total = 0;
  let current = 0;
  let seen = false;
  for (const word of words) {
    if (word === "and") continue;
    if (word === "hundred") {
      current = (current || 1) * 100;
      seen = true;
    } else if (word === "thousand") {
      total += (current || 1) * 1000;
      current = 0;
      seen = true;
    } else if (word === "million") {
      total = (total + (current || 1)) * 1e6;
      current = 0;
      seen = true;
    } else if (EN_VALUE[word] != null) {
      current += EN_VALUE[word];
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

function writtenEnglishPrices(text) {
  return String(text || "").replace(
    /\b((?:(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|and)[-\s]+)+)(dollars?)\b/gi,
    (match, words) => {
      const value = englishPhraseValue(words.toLowerCase().replace(/-/g, " ").trim().split(/\s+/));
      if (value == null) return match;
      return `$${value.toLocaleString("en-US")}`;
    }
  );
}

/** Turn a spoken phone line back into the written reply the checks already understand. */
function writtenFromSpeech(text) {
  const models = MODEL_WRITTEN.reduce((line, [re, written]) => line.replace(re, written), String(text || ""));
  return writtenEnglishPrices(models);
}

module.exports = {
  pronounceForSpeech,
  writtenFromSpeech,
  numberToEnglish,
  dollarsToEnglishSpoken,
};
