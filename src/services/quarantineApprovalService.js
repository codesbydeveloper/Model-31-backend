const MerchandisingVehicle = require("../models/MerchandisingVehicle");

async function activateApprovedQuarantine(row) {
  let payload = {};
  try {
    payload = JSON.parse(row.sanitized_payload || "{}");
  } catch {
    payload = {};
  }
  const vin = String(payload.vin || row.vin || "").toUpperCase();
  if (!vin) return null;

  const existing = await MerchandisingVehicle.findById(vin, row.dealership_id);
  const year = payload.year || null;
  const make = payload.make || null;
  const model = payload.model || null;
  const vehicleName =
    row.vehicle ||
    [year, make, model].filter(Boolean).join(" ") ||
    vin;
  const data = {
    dealershipId: row.dealership_id,
    stockNumber: payload.stockNumber || row.stock_number || existing?.stockNumber || undefined,
    vin,
    year: year || existing?.year || null,
    make: make || existing?.make || null,
    model: model || existing?.model || null,
    mileage: payload.mileage ?? existing?.mileage ?? null,
    vehicle: vehicleName,
    price: Number(payload.price ?? row.uploaded_price) || existing?.price || 0,
    status: existing?.status || "LIVE",
  };
  if (existing && existing.dealershipId === row.dealership_id) {
    return MerchandisingVehicle.update(existing.id, data);
  }
  return MerchandisingVehicle.create(data);
}

module.exports = { activateApprovedQuarantine };
