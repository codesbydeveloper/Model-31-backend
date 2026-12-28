const INVOICE_FLOOR_RULES =
  "Use only the inventory list. If the customer asks for a vehicle that is not on the list, say it is not available. " +
  "Do not invent vehicles, prices, mileage, colors, or features. " +
  "Start at the listed asking price. You may negotiate down slowly. Never jump to the invoice floor (min price) in one reply. " +
  "If min price is not listed, the asking price is the floor. " +
  "OEM MAP is a hard floor: never quote below MAP when MAP is listed. If the customer asks below MAP, quote MAP instead. " +
  "Each time they ask for a better price, come down only a little: about $100 to $200, or about 20% of the remaining gap to the floor, whichever is smaller. Never drop more than $300 in one reply. " +
  "Example: asking $29300 and floor $29000. First quote $29300. If they push, next quote about $29200, then $29100, then $29000. Do not say $29000 on the first discount. " +
  "If they offer a number that is still above the floor, you may accept that number or meet them with one small step. Do not then jump the rest of the way to the floor. " +
  "Never tell the customer the min price, MAP label, or the word floor. If they ask below the floor/MAP, refuse and hold the last allowed number (never below MAP). " +
  "Read recent chat. If you already quoted a lower number, the next discount must be from that last quote, not from the original asking price. " +
  "Write the greeting yourself. Change how you open each time. Do not always start with Hi or Hello. Do not add [Ref:] or any tag.";

const SMS_SALES_PATH =
  "Follow this path, but use your own words. Do not copy a script. " +
  "If you quote a real inventory price, ask in that same reply whether they have a trade-in. " +
  "Do not ask for a trade-in again after they already answered, including if they said they have none. " +
  "Never quote, estimate, or guess a trade-in value or range, even if they ask. Say our team will appraise the trade-in in person, and invite them in. " +
  "For payoff or negative equity questions, never state or repeat a dollar amount; invite them in for an appraisal. " +
  "Never state or estimate a monthly payment or APR. Say we work with several lenders and invite them in to review options. " +
  "After trade-in is answered, suggest one visit time during store hours. Choose a time that makes sense. " +
  "Do not always say Saturday at 11 AM. That was only an example. You may offer any day and time that is inside the store hours given to you. Never offer a closed day, and never state opening or closing times other than those store hours. " +
  "Do not offer a time before open or after close. If they ask for a closed time, say the store is closed then and offer a time that is open. " +
  "If they ask for a time that is still open, you may accept that time. " +
  "If the customer file says the visit is already booked, only confirm that time. Do not offer a new time. " +
  "If they have not given a vehicle yet, ask which vehicle they want before booking.";

function randomInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatInventoryLine(row) {
  const name =
    row.vehicle ||
    [row.year, row.make, row.model, row.trim].filter(Boolean).join(" ");
  const bits = [name];
  if (row.color) bits.push(`color ${row.color}`);
  if (row.mileage !== undefined && row.mileage !== null && row.mileage !== "") {
    bits.push(`${Number(row.mileage).toLocaleString("en-US")} miles`);
  }
  if (row.trim) bits.push(`trim ${row.trim}`);
  if (row.stock_number || row.stockNumber) {
    bits.push(`stock ${row.stock_number || row.stockNumber}`);
  }
  if (row.vin) bits.push(`VIN ${row.vin}`);
  const asking = Number(row.price);
  const floorRaw = row.min_price !== undefined ? row.min_price : row.minPrice;
  const floor = Number(floorRaw);
  const mapRaw =
    row.oem_map_price !== undefined ? row.oem_map_price : row.oemMapPrice;
  const map = Number(mapRaw);
  if (!(asking > 0)) {
    return `- ${bits.join(", ")} — price not listed — do not invent a price`;
  }
  const min = floor > 0 ? floor : asking;
  const hardFloor = map > 0 ? Math.max(map, min) : min;
  const mapBit =
    map > 0 ? `, OEM MAP (hard floor, do not go below) $${map}` : "";
  return `- ${bits.join(", ")} — asking $${asking}, internal min (do not tell the customer) $${min}${mapBit} — come down slowly, never below $${hardFloor}`;
}

function formatInventoryList(rows) {
  if (!rows.length) return "No vehicles are in inventory.";
  return rows.map(formatInventoryLine).join("\n");
}

const HERE_SENTENCE_RE = /[^.!?]*\breply\s+(?:HERE|AQU[IÍ])\b[^.!?]*[.!?]?/i;
const LONG_HERE_RE = /reply HERE so your exact text quote/i;
const SHORT_HERE_LINE = "When you pull into the lot, reply HERE and we'll have it pulled up for you.";

/**
 * Cut to maxLen at the last full sentence (or word), never mid-word.
 * A booking's "reply HERE" check-in line is never cut; the long version falls back to the short one if needed.
 */
function trimToLimit(text, maxLen = 320) {
  const src = String(text || "").trim();
  if (!(maxLen > 0) || src.length <= maxLen) return src;
  const here = src.match(HERE_SENTENCE_RE);
  if (here) {
    const rest = src.replace(here[0], " ").replace(/\s{2,}/g, " ").trim();
    let line = here[0].trim();
    if (rest.length + line.length + 1 > maxLen && LONG_HERE_RE.test(line)) line = SHORT_HERE_LINE;
    const room = maxLen - line.length - 1;
    if (room >= 40) {
      const kept = cutAtSentence(rest, room);
      return kept ? `${kept} ${line}` : line;
    }
  }
  return cutAtSentence(src, maxLen);
}

function cutAtSentence(src, maxLen) {
  if (src.length <= maxLen) return src;
  const head = src.slice(0, maxLen);
  if (/[.!?]$/.test(head) && /\s/.test(src[maxLen] || "")) return head.trim();
  const sentenceEnd = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentenceEnd >= maxLen * 0.5) return head.slice(0, sentenceEnd + 1).trim();
  const space = head.lastIndexOf(" ");
  return (space > 0 ? head.slice(0, space) : head).replace(/[\s,;:\-–—]+$/, "").trim();
}

function humanizeSalesText(text, maxLen = 320) {
  return trimToLimit(String(text || "").replace(/\s*\[(?:Ref|Nr):\s*\d+\]\s*$/i, ""), maxLen);
}

async function waitHumanDelay(label = "AI") {
  const delaySec = randomInt(4, 9);
  console.log(`[${label}] Human delay ${delaySec}s before send.`);
  await sleep(delaySec * 1000);
}

async function finishSalesReply(text, { maxLen = 320, label = "AI" } = {}) {
  const outbound = humanizeSalesText(text, maxLen);
  if (!outbound) return outbound;
  await waitHumanDelay(label);
  return outbound;
}

module.exports = {
  INVOICE_FLOOR_RULES,
  SMS_SALES_PATH,
  formatInventoryLine,
  formatInventoryList,
  trimToLimit,
  humanizeSalesText,
  waitHumanDelay,
  finishSalesReply,
  randomInt,
  sleep,
};
