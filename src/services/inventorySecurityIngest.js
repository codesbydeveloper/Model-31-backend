const { randomUUID } = require("crypto");
const pool = require("../config/database");
const MerchandisingVehicle = require("../models/MerchandisingVehicle");
const { rowsToObjects, cell } = require("./bdcLeadManagerService");
const {
  MAX_FILE_BYTES,
  MAX_ROWS,
  sha256Hex,
  normalizeText,
  parseStrictNumber,
  normalizeRowHeaders,
  isValidVinFormat,
  verifyVinWithNhtsa,
  inspectUntrustedText,
  buildSafeQuarantinePayload,
} = require("./securityFoundation");
const { writeAudit } = require("./aiAuthorizationService");

function reasonLabel(code) {
  const map = {
    INVALID_VIN_FORMAT: "Bad VIN",
    NHTSA_VIN_REJECTED: "Bad VIN",
    NHTSA_UNAVAILABLE: "Unverified VIN",
    SUSPICIOUS_PRICE: "Unusual price",
    DUPLICATE_VIN_IN_FILE: "Duplicate VIN",
    UNSAFE_TEXT: "Unsafe text",
    INVALID_PRICE: "Unusual price",
    MISSING_REQUIRED: "Bad VIN",
    FORMULA_OR_BAD_TEXT: "Unsafe text",
    UNAUTHORIZED_DISCOUNT_BLOCKED: "Blocked price",
  };
  return map[code] || code;
}

async function findActivePrice(dealershipId, vin, make, model, year) {
  if (vin) {
    const byVin = await MerchandisingVehicle.findById(vin, dealershipId);
    if (byVin && byVin.dealershipId === dealershipId) return Number(byVin.price) || 0;
  }
  const [rows] = await pool.query(
    `SELECT price FROM merchandising_vehicles
     WHERE dealership_id = ?
       AND (? IS NULL OR make = ?)
       AND (? IS NULL OR model = ?)
       AND (? IS NULL OR year = ?)
       AND status = 'LIVE'
     ORDER BY updated_at DESC
     LIMIT 5`,
    [dealershipId, make || null, make || null, model || null, model || null, year || null, year || null]
  );
  if (!rows.length) return 0;
  const prices = rows.map((row) => Number(row.price) || 0).filter((n) => n > 0);
  if (!prices.length) return 0;
  return prices.reduce((a, b) => a + b, 0) / prices.length;
}

function suspiciousPrice(uploaded, active) {
  if (!(uploaded > 0)) return true;
  if (!(active > 0)) return uploaded < 500;
  if (uploaded < active * 0.35) return true;
  if (uploaded < 100 && active > 1000) return true;
  return false;
}

async function activateVersion(dealershipId, version) {
  const existing = await MerchandisingVehicle.findById(version.vin, dealershipId);
  const vehicleName = [version.year, version.make, version.model, version.trim_level]
    .filter(Boolean)
    .join(" ");
  const payload = {
    dealershipId,
    stockNumber: version.stock_number || existing?.stockNumber || undefined,
    vin: version.vin,
    year: version.year || existing?.year || null,
    make: version.make || existing?.make || null,
    model: version.model || existing?.model || null,
    trim: version.trim_level || existing?.trim || null,
    mileage: version.mileage ?? existing?.mileage ?? null,
    vehicle: vehicleName || existing?.vehicle || version.vin,
    price: Number(version.price) || existing?.price || 0,
    minPrice: existing?.minPrice ?? null,
    status: existing?.status === "SOLD" ? "LIVE" : existing?.status || "LIVE",
  };
  if (existing && existing.dealershipId === dealershipId) {
    return MerchandisingVehicle.update(existing.id, payload);
  }
  return MerchandisingVehicle.create(payload);
}

async function processSecureInventoryCsv({
  dealershipId,
  sourceName,
  fileBuffer,
  actor = "system",
}) {
  if (!fileBuffer || !Buffer.isBuffer(fileBuffer)) {
    throw Object.assign(new Error("CSV file is required"), { statusCode: 400 });
  }
  if (fileBuffer.length > MAX_FILE_BYTES) {
    throw Object.assign(new Error("File is larger than 25 MB"), { statusCode: 400 });
  }

  const checksum = sha256Hex(fileBuffer);
  const batchId = `batch_${randomUUID().slice(0, 8)}`;

  try {
    await pool.query(
      `INSERT INTO ingestion_batches
        (id, dealership_id, file_checksum, source_type, source_name, status)
       VALUES (?, ?, ?, 'csv_inventory', ?, 'PROCESSING')`,
      [batchId, dealershipId, checksum, String(sourceName || "inventory.csv").slice(0, 255)]
    );
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return {
        action: "duplicate_file",
        message: "Same file already received for this dealership",
        checksum,
      };
    }
    throw err;
  }

  let accepted = 0;
  let quarantined = 0;
  let duplicates = 0;
  let total = 0;

  try {
    const text = fileBuffer.toString("utf8");
    const rawRows = rowsToObjects(text);
    if (rawRows.length > MAX_ROWS) {
      await pool.query(
        `UPDATE ingestion_batches
         SET status = 'REJECTED', total_rows = ?, completed_at = UTC_TIMESTAMP()
         WHERE id = ?`,
        [rawRows.length, batchId]
      );
      throw Object.assign(new Error("File has more than 25,000 rows"), { statusCode: 400 });
    }

    const seenVins = new Set();
    for (const raw of rawRows) {
      total += 1;
      const codes = [];
      let row;
      try {
        row = normalizeRowHeaders(raw);
      } catch (err) {
        codes.push(String(err.message || "DUPLICATE_HEADER"));
        row = raw;
      }

      let vin = String(cell(row, "vin") || "").toUpperCase();
      let stockNumber = "";
      let year = null;
      let make = "";
      let model = "";
      let trim = "";
      let price = null;
      let mileage = null;
      let description = "";
      let imageUrl = "";

      try {
        stockNumber = normalizeText(String(cell(row, "stocknumber", "stock_number", "stock") || ""), 50);
        year = Number(cell(row, "year")) || null;
        make = normalizeText(String(cell(row, "make") || ""), 50);
        model = normalizeText(String(cell(row, "model") || ""), 50);
        trim = normalizeText(String(cell(row, "trim") || ""), 100);
        const priceRaw = cell(row, "price");
        price = priceRaw === "" ? null : parseStrictNumber(String(priceRaw));
        const milesRaw = cell(row, "mileage", "miles");
        mileage = milesRaw === "" ? null : Number(String(milesRaw).replace(/[^0-9]/g, "")) || null;
        imageUrl = normalizeText(String(cell(row, "image_url", "image", "photo_url", "photo") || ""), 500);
        const desc = cell(row, "description", "notes");
        if (desc) {
          const inspected = inspectUntrustedText(desc);
          description = inspected.text;
          if (inspected.suspicious) codes.push("UNSAFE_TEXT");
        }
      } catch {
        codes.push("FORMULA_OR_BAD_TEXT");
      }

      if (!vin || !isValidVinFormat(vin)) codes.push("INVALID_VIN_FORMAT");
      if (vin && seenVins.has(vin)) {
        codes.push("DUPLICATE_VIN_IN_FILE");
        duplicates += 1;
      }
      if (vin) seenVins.add(vin);
      if (price == null || !(price > 0)) codes.push("INVALID_PRICE");

      const nhtsa = vin && isValidVinFormat(vin) ? await verifyVinWithNhtsa(vin) : { ok: false };
      if (vin && isValidVinFormat(vin) && !nhtsa.ok) {
        codes.push(nhtsa.reason || "NHTSA_VIN_REJECTED");
      } else if (nhtsa.ok) {
        year = year || nhtsa.year;
        make = make || nhtsa.make || make;
        model = model || nhtsa.model || model;
      }

      const activePrice = await findActivePrice(dealershipId, vin, make, model, year);
      if (price != null && suspiciousPrice(price, activePrice)) codes.push("SUSPICIOUS_PRICE");

      if (codes.length) {
        quarantined += 1;
        const vehicle = [year, make, model, trim].filter(Boolean).join(" ") || vin || "Unknown";
        await pool.query(
          `INSERT INTO quarantined_rows
            (id, dealership_id, batch_id, vin, stock_number, vehicle, uploaded_price, active_price,
             source_name, sanitized_payload, rejection_codes, detail_text)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            `qrow_${randomUUID().slice(0, 8)}`,
            dealershipId,
            batchId,
            vin || null,
            stockNumber || null,
            vehicle.slice(0, 255),
            price,
            activePrice || null,
            String(sourceName || "inventory.csv").slice(0, 255),
            JSON.stringify(buildSafeQuarantinePayload({ vin, stockNumber, year, make, model, price, mileage, description })),
            JSON.stringify(codes),
            codes.map(reasonLabel).join(", ").slice(0, 500),
          ]
        );
        await writeAudit({
          dealershipId,
          action: "INGEST_QUARANTINE",
          vin: vin || null,
          authorized: false,
          reasonCode: codes[0],
          actor,
          metadata: { codes, batchId },
        });
        continue;
      }

      await pool.query(
        `INSERT INTO inventory_versions
          (batch_id, dealership_id, vin, stock_number, year, make, model, trim_level, price, mileage, description, verification_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'VERIFIED')`,
        [
          batchId,
          dealershipId,
          vin,
          stockNumber || null,
          year,
          make || null,
          model || null,
          trim || null,
          price,
          mileage,
          description || null,
        ]
      );
      const [versionRows] = await pool.query(
        `SELECT * FROM inventory_versions WHERE batch_id = ? AND vin = ? LIMIT 1`,
        [batchId, vin]
      );
      const activated = await activateVersion(dealershipId, versionRows[0]);
      if (activated?.id && imageUrl) {
        await MerchandisingVehicle.upsertPrimaryImage(activated.id, imageUrl);
      }
      accepted += 1;
      await writeAudit({
        dealershipId,
        action: "INGEST_ACCEPTED",
        vin,
        authorized: true,
        reasonCode: "ROW_ACCEPTED",
        actor,
        metadata: { batchId, price },
      });
    }

    await pool.query(
      `UPDATE ingestion_batches
       SET status = 'COMPLETED',
           total_rows = ?,
           accepted_rows = ?,
           quarantined_rows = ?,
           duplicate_rows = ?,
           completed_at = UTC_TIMESTAMP()
       WHERE id = ?`,
      [total, accepted, quarantined, duplicates, batchId]
    );

    return {
      action: "inventory_batch",
      batchId,
      checksum,
      total,
      accepted,
      quarantined,
      duplicates,
    };
  } catch (err) {
    await pool.query(
      `UPDATE ingestion_batches
       SET status = 'FAILED', completed_at = UTC_TIMESTAMP()
       WHERE id = ? AND status = 'PROCESSING'`,
      [batchId]
    );
    throw err;
  }
}

/**
 * Step 15: dealer CSV Hub upload can open a batch + quarantine bad rows
 * so Super Admin security alerts show them (PQC / insider).
 */
async function beginPortalInventoryBatch(dealershipId, fileBuffer, sourceName = "inventory.csv") {
  const batchId = `batch_${randomUUID().slice(0, 8)}`;
  // Unique per upload so re-tests aren't blocked by checksum uniqueness.
  const base = fileBuffer && Buffer.isBuffer(fileBuffer) ? sha256Hex(fileBuffer) : randomUUID();
  const checksum = `${String(base).slice(0, 40)}_${Date.now().toString(36)}`;
  await pool.query(
    `INSERT INTO ingestion_batches
      (id, dealership_id, file_checksum, source_type, source_name, status)
     VALUES (?, ?, ?, 'csv_inventory_portal', ?, 'PROCESSING')`,
    [batchId, dealershipId, checksum.slice(0, 64), String(sourceName || "inventory.csv").slice(0, 255)]
  );
  return { batchId, checksum };
}

async function finishPortalInventoryBatch(
  batchId,
  { total = 0, accepted = 0, quarantined = 0, duplicates = 0 } = {}
) {
  await pool.query(
    `UPDATE ingestion_batches
     SET status = 'COMPLETED',
         total_rows = ?,
         accepted_rows = ?,
         quarantined_rows = ?,
         duplicate_rows = ?,
         completed_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [total, accepted, quarantined, duplicates, batchId]
  );
}

async function insertQuarantineRow({
  dealershipId,
  batchId,
  vin = null,
  stockNumber = null,
  vehicle = "",
  uploadedPrice = null,
  activePrice = null,
  sourceName = "inventory.csv",
  codes = [],
  payload = {},
  actor = "dealer_portal",
}) {
  const id = `qrow_${randomUUID().slice(0, 8)}`;
  const cleanCodes = (codes || []).map((c) => String(c));
  await pool.query(
    `INSERT INTO quarantined_rows
      (id, dealership_id, batch_id, vin, stock_number, vehicle, uploaded_price, active_price,
       source_name, sanitized_payload, rejection_codes, detail_text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      dealershipId,
      batchId,
      vin || null,
      stockNumber || null,
      String(vehicle || vin || "Unknown").slice(0, 255),
      uploadedPrice,
      activePrice,
      String(sourceName || "inventory.csv").slice(0, 255),
      JSON.stringify(
        buildSafeQuarantinePayload({
          vin,
          stockNumber,
          ...payload,
        })
      ),
      JSON.stringify(cleanCodes),
      cleanCodes.map(reasonLabel).join(", ").slice(0, 500),
    ]
  );
  await writeAudit({
    dealershipId,
    action: "INGEST_QUARANTINE",
    vin: vin || null,
    authorized: false,
    reasonCode: cleanCodes[0] || "QUARANTINED",
    actor,
    metadata: { codes: cleanCodes, batchId, alert: true },
  });
  return { id, codes: cleanCodes };
}

module.exports = {
  processSecureInventoryCsv,
  reasonLabel,
  suspiciousPrice,
  findActivePrice,
  beginPortalInventoryBatch,
  finishPortalInventoryBatch,
  insertQuarantineRow,
};
