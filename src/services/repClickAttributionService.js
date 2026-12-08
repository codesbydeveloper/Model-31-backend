/**
 * Bio link → Redis last_rep_click fallback.
 * Key: last_rep_click:{dealerId}:{stock} = REP_01 (15 min TTL)
 * If buyer deletes [Ref: REP_01] but keeps Stock #, still credit that rep.
 */
const { redisGet, redisSet } = require("../config/redis");
const { normalizeRepCode, DEALER_CODE } = require("./billboardRepCodeService");

const TTL_SECONDS = 15 * 60;

function normalizeStock(stock) {
  return String(stock || "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
}

function clickKey(dealerId, stock) {
  const dealer = String(dealerId || "").trim();
  const stockNo = normalizeStock(stock);
  if (!dealer || !stockNo) return "";
  return `last_rep_click:${dealer}:${stockNo}`;
}

async function rememberRepClick({ dealerId, repCode, stock }) {
  const key = clickKey(dealerId, stock);
  const code = normalizeRepCode(repCode);
  if (!key || !code || code === DEALER_CODE) {
    return { stored: false, reason: "missing_or_dealer_code" };
  }
  const backend = await redisSet(key, code, TTL_SECONDS);
  return {
    stored: true,
    key,
    repCode: code,
    ttlSeconds: TTL_SECONDS,
    backend,
  };
}

async function getLastRepClick({ dealerId, stock }) {
  const key = clickKey(dealerId, stock);
  if (!key) return null;
  const value = await redisGet(key);
  const code = normalizeRepCode(value);
  if (!code || code === DEALER_CODE) return null;
  return code;
}

module.exports = {
  TTL_SECONDS,
  clickKey,
  rememberRepClick,
  getLastRepClick,
  normalizeStock,
};
