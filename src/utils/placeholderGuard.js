/**
 * Never send template placeholders like "[Your Name]" or "[Dealership]" to a buyer.
 * A placeholder alone on a sign-off line becomes the dealer's team name; inline ones are removed.
 */
const PLACEHOLDER_RE = /\[[^\[\]\n]{1,60}\]/g;
const DEALER_RE = /^\s*(?:the\s+)?(?:dealer(?:ship)?|store|company|business)(?:\s+name)?\s*$/i;

function teamSigner(dealerName) {
  const name = String(dealerName || "").trim();
  return name ? `The ${name} Team` : "Our Sales Team";
}

function removePlaceholders(text, { dealerName = "" } = {}) {
  const src = String(text || "");
  if (!src.includes("[")) return src;
  const dealer = String(dealerName || "").trim();
  return src
    .split("\n")
    .map((line) => {
      const only = line.trim().match(/^\[([^\[\]\n]{1,60})\]$/);
      if (!only) return line;
      return DEALER_RE.test(only[1]) ? dealer || teamSigner(dealer) : teamSigner(dealer);
    })
    .join("\n")
    .replace(PLACEHOLDER_RE, (match) => (DEALER_RE.test(match.slice(1, -1)) && dealer ? dealer : ""))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([,.!?])/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/([,.!?¿¡])[ \t]*,/g, "$1")
    .replace(/\n[ \t]+\n/g, "\n\n")
    .trim();
}

function hasPlaceholder(text) {
  return /\[[^\[\]\n]{1,60}\]/.test(String(text || ""));
}

module.exports = { removePlaceholders, hasPlaceholder, teamSigner };
