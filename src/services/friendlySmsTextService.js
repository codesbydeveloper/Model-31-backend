const { DEALER_CODE, normalizeRepCode } = require("./billboardRepCodeService");

/**
 * Step 2: Friendly SMS body for bio links, QR, captions, and share.
 *
 * No car →
 *   Hey! Saw your page—can you text me the real out-the-door price & availability? [Ref: REP_01]
 * Car →
 *   Hey! Is the 2023 Honda Accord LX (Stock #A1023) still available? Can you text me the real out-the-door price? [Ref: REP_01]
 */

function normalizeRefCode(code) {
  return normalizeRepCode(code) || DEALER_CODE;
}

function stockOf(carOrStock) {
  if (carOrStock == null || carOrStock === "") return "";
  if (typeof carOrStock === "string" || typeof carOrStock === "number") {
    return String(carOrStock).trim().toUpperCase();
  }
  return String(
    carOrStock.stockNumber ||
      carOrStock.stock_number ||
      carOrStock.stock ||
      (carOrStock.vin ? String(carOrStock.vin).slice(-6) : "") ||
      ""
  )
    .trim()
    .toUpperCase();
}

function vehicleLabel(car = {}) {
  const explicit = String(car.vehicle || car.title || car.vehicleTitle || "").trim();
  if (explicit) return explicit;
  return [car.year, car.make, car.model, car.trim]
    .filter((part) => part !== undefined && part !== null && String(part).trim() !== "")
    .map((part) => String(part).trim())
    .join(" ")
    .trim();
}

/**
 * @param {object} options
 * @param {string} [options.repCode]
 * @param {object|null} [options.car] year/make/model/trim/vehicle/stockNumber
 * @param {string} [options.stock] stock override
 * @param {string} [options.year]
 * @param {string} [options.make]
 * @param {string} [options.model]
 * @param {string} [options.trim]
 * @param {string} [options.vehicleTitle]
 */
function buildFriendlySmsText(options = {}) {
  const ref = normalizeRefCode(options.repCode || options.code || DEALER_CODE);
  const car = options.car
    ? options.car
    : options.year || options.make || options.model || options.vehicleTitle
      ? {
          year: options.year,
          make: options.make,
          model: options.model,
          trim: options.trim,
          vehicle: options.vehicleTitle,
          stockNumber: options.stock,
        }
      : null;

  const stock = stockOf(options.stock || car);
  const title = vehicleLabel(car || {});

  if (title && stock) {
    return `Hey! Is the ${title} (Stock #${stock}) still available? Can you text me the real out-the-door price? [Ref: ${ref}]`;
  }
  if (title) {
    return `Hey! Is the ${title} still available? Can you text me the real out-the-door price? [Ref: ${ref}]`;
  }
  if (stock) {
    return `Hey! Is Stock #${stock} still available? Can you text me the real out-the-door price? [Ref: ${ref}]`;
  }
  return `Hey! Saw your page—can you text me the real out-the-door price & availability? [Ref: ${ref}]`;
}

/** Old formats still accepted by the scanner (Step 3). */
function buildLegacySmsText({ repCode, stock = "" } = {}) {
  const ref = normalizeRefCode(repCode);
  const stockNo = stockOf(stock);
  if (stockNo) return `INFO ${stockNo} Code: ${ref}`;
  return `Code: ${ref}`;
}

module.exports = {
  buildFriendlySmsText,
  buildLegacySmsText,
  normalizeRefCode,
  stockOf,
  vehicleLabel,
};
