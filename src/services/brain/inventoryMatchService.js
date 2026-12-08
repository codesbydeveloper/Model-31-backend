/**
 * STEP 1: free-text → ranked LIVE inventory matches for Model 31 Brain.
 */
const pool = require("../../config/database");

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "do",
  "does",
  "did",
  "you",
  "your",
  "have",
  "has",
  "any",
  "got",
  "get",
  "for",
  "and",
  "or",
  "to",
  "of",
  "in",
  "on",
  "at",
  "with",
  "about",
  "looking",
  "interested",
  "available",
  "availability",
  "still",
  "there",
  "this",
  "that",
  "car",
  "cars",
  "vehicle",
  "vehicles",
  "please",
  "can",
  "could",
  "would",
  "want",
  "need",
  "info",
  "information",
  "price",
  "pricing",
  "cost",
  "how",
  "much",
  "what",
  "when",
  "where",
  "who",
  "why",
  "hi",
  "hey",
  "hello",
  "thanks",
  "thank",
]);

function tokenize(text) {
  return (
    String(text || "")
      .toLowerCase()
      .match(/[a-z0-9]{2,}/g)
      ?.filter((t) => !STOP_WORDS.has(t)) || []
  );
}

function searchableVehicle(row) {
  return [
    row.year,
    row.make,
    row.model,
    row.trim,
    row.color,
    row.stock_number,
    row.vin,
    row.vehicle,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function scoreVehicle(row, tokens) {
  if (!tokens.length) return 0;
  const hay = searchableVehicle(row);
  let score = 0;
  for (const token of tokens) {
    if (hay.includes(token)) score += token.length >= 4 ? 2 : 1;
  }
  const make = String(row.make || "").toLowerCase();
  const model = String(row.model || "").toLowerCase();
  if (make && tokens.includes(make)) score += 3;
  if (model && tokens.some((t) => model.includes(t) || t.includes(model))) score += 4;
  return score;
}

function mapVehicle(row) {
  return {
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim || "",
    color: row.color || "",
    mileage: row.mileage,
    vin: row.vin || "",
    stockNumber: row.stock_number || "",
    vehicle: row.vehicle || "",
    askingPrice: row.price != null ? Number(row.price) : null,
    minPrice: row.min_price != null ? Number(row.min_price) : null,
    oemMapPrice: row.oem_map_price != null ? Number(row.oem_map_price) : null,
    status: row.status,
  };
}

async function loadLiveInventory(dealershipId, limit = 50) {
  const [rows] = await pool.query(
    `SELECT year, make, model, trim, mileage, color, vin, stock_number, vehicle,
            price, min_price, oem_map_price, status
     FROM merchandising_vehicles
     WHERE dealership_id = ?
       AND status = 'LIVE'
     ORDER BY updated_at DESC
     LIMIT ?`,
    [dealershipId, limit]
  );
  return rows;
}

/**
 * @returns {{ matches: object[], tokens: string[], matchedByToken: boolean }}
 */
async function matchInventory(dealershipId, buyerMessage, { limit = 5 } = {}) {
  const rows = await loadLiveInventory(dealershipId, 50);
  const tokens = tokenize(buyerMessage);
  if (!rows.length) {
    return { matches: [], tokens, matchedByToken: false };
  }

  const scored = rows
    .map((row) => ({ row, score: scoreVehicle(row, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length) {
    return {
      matches: scored.slice(0, limit).map((x) => mapVehicle(x.row)),
      tokens,
      matchedByToken: true,
    };
  }

  // No token hit → give Brain a small recent LIVE sample (Brian-style fallback).
  return {
    matches: rows.slice(0, Math.min(3, limit)).map(mapVehicle),
    tokens,
    matchedByToken: false,
  };
}

module.exports = {
  tokenize,
  matchInventory,
  loadLiveInventory,
  mapVehicle,
};
