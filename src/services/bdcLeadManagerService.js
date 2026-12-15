const { randomUUID } = require("crypto");
const pool = require("../config/database");
const Lead = require("../models/Lead");
const MerchandisingVehicle = require("../models/MerchandisingVehicle");
const AppError = require("../utils/AppError");
const { normalizePhone } = require("../utils/smsPhone");

const CHARGE_AMOUNT = 31;

function headerKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^\uFEFF/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function parseCsv(text) {
  const src = String(text || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((item) => item.some((value) => String(value || "").trim()));
}

function rowsToObjects(text) {
  const table = parseCsv(text);
  if (!table.length) return [];
  const headers = table[0].map(headerKey);
  return table.slice(1).map((cells) => {
    const item = {};
    headers.forEach((key, index) => {
      if (key) item[key] = String(cells[index] || "").trim();
    });
    return item;
  });
}

function cell(row, ...keys) {
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return "";
}

function fileText(file) {
  if (!file?.buffer) throw new AppError("CSV file is required", 400);
  return file.buffer.toString("utf8");
}

function parseConsentStatus(raw) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return null;
  if (["1", "true", "yes", "y", "consented", "opt_in", "opted_in", "opt-in"].includes(value)) return 1;
  if (["0", "false", "no", "n", "not_consented", "opt_out", "opted_out", "opt-out"].includes(value)) return 0;
  return null;
}

function validDateParts(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function formatMysqlDateTime(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function parseConsentTimestamp(raw) {
  const value = String(raw || "").trim();
  if (!value) return { ok: false, reason: "no consent", value: null };

  let date = null;
  let match = value.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/
  );
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = match[4] === undefined ? 0 : Number(match[4]);
    const minute = match[5] === undefined ? 0 : Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    if (!validDateParts(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return { ok: false, reason: "invalid consent date", value: null };
    }
    date = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? new Date(value) : new Date(year, month - 1, day, hour, minute, second);
  } else {
    match = value.match(
      /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i
    );
    if (!match) return { ok: false, reason: "invalid consent date", value: null };
    const month = Number(match[1]);
    const day = Number(match[2]);
    const year = Number(match[3]);
    let hour = match[4] === undefined ? 0 : Number(match[4]);
    const minute = match[5] === undefined ? 0 : Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    const meridiem = String(match[7] || "").toUpperCase();
    if (meridiem) {
      if (hour < 1 || hour > 12) return { ok: false, reason: "invalid consent date", value: null };
      if (meridiem === "PM" && hour < 12) hour += 12;
      if (meridiem === "AM" && hour === 12) hour = 0;
    }
    if (!validDateParts(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return { ok: false, reason: "invalid consent date", value: null };
    }
    date = new Date(year, month - 1, day, hour, minute, second);
  }

  if (!date || Number.isNaN(date.getTime())) {
    return { ok: false, reason: "invalid consent date", value: null };
  }
  if (date.getTime() > Date.now()) {
    return { ok: false, reason: "consent date is in the future", value: null };
  }
  return { ok: true, reason: "", value: formatMysqlDateTime(date) };
}

function parseCsvConsent(row) {
  const statusRaw = cell(row, "tcpa_consent_status", "consent_status", "tcpa_consent");
  const timestampRaw = cell(row, "consent_timestamp", "consent_date", "consent_datetime");
  const source = cell(row, "consent_source", "consent_method");
  const signature = cell(row, "consent_ip_or_signature", "consent_ip", "consent_signature", "ip_or_signature");
  const status = parseConsentStatus(statusRaw);
  const timestamp = parseConsentTimestamp(timestampRaw);
  const valid = status === 1 && timestamp.ok && Boolean(source) && Boolean(signature);

  let reason = "";
  if (!statusRaw && !timestampRaw && !source && !signature) reason = "no consent";
  else if (status !== 1) reason = "no consent";
  else if (!timestampRaw || !source || !signature) reason = "consent details incomplete";
  else if (!timestamp.ok) reason = timestamp.reason;

  return {
    valid,
    reason,
    data: {
      tcpaConsentStatus: valid ? 1 : 0,
      consentTimestamp: valid ? timestamp.value : null,
      consentSource: source || null,
      consentIpOrSignature: signature || null,
    },
  };
}

function bdcLead(lead) {
  const sold = String(lead.status || "").toUpperCase() === "CLOSED";
  return {
    id: lead.id,
    customerName: lead.customerName,
    customerPhone: lead.customerPhone,
    customerEmail: lead.customerEmail || "",
    vehicleInterest: lead.vehicle || "",
    tradeIn: lead.tradeIn || "",
    status: lead.status,
    canMarkSold: !sold,
    markSoldUrl: `/api/dealership/crm/leads/${lead.id}/mark-sold`,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  };
}

async function getOverview(dealershipId, query = {}) {
  const [result, stats] = await Promise.all([
    Lead.list({
      dealershipId,
      search: query.search || "",
      page: query.page,
      limit: query.limit || 50,
    }),
    Lead.getStats(dealershipId),
  ]);
  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM merchandising_vehicles WHERE dealership_id = ?`,
    [dealershipId]
  );
  return {
    pageTitle: "BDC Lead Manager",
    description: "Upload the leads and inventory files from the dealership's own system. No CRM connection.",
    leadsCount: stats.total || 0,
    vehiclesCount: Number(countRows[0]?.total) || 0,
    chargesCount: await countCharges(dealershipId),
    leads: (result.leads || result.items || []).map(bdcLead),
    pagination: result.pagination,
    uploadLeadsUrl: "/api/dealership/crm/leads/upload",
    uploadInventoryUrl: "/api/dealership/crm/inventory/upload",
    uploadSoldUrl: "/api/dealership/crm/sold/upload",
    sampleLeadsUrl: "/api/dealership/crm/leads/sample",
    sampleInventoryUrl: "/api/dealership/crm/inventory/sample",
    sampleSoldUrl: "/api/dealership/crm/sold/sample",
    chargesUrl: "/api/dealership/crm/sold",
    verifiedSoldUrl: "/api/dealership/crm/verified-sold",
    verifiedSoldExportUrl: "/api/dealership/crm/verified-sold/export",
    hubUrl: "/api/dealership/crm/hub",
    leadColumns: [
      "name",
      "phone",
      "email",
      "vehicle_interest",
      "trade_in",
      "tcpa_consent_status",
      "consent_timestamp",
      "consent_source",
      "consent_ip_or_signature",
    ],
    leadRequiredColumns: ["name", "phone", "vehicle_interest"],
    inventoryColumns: [
      "vin",
      "stock_number",
      "year",
      "make",
      "model",
      "trim",
      "mileage",
      "color",
      "price",
      "floor_price",
      "oem_map_price",
      "image_url",
    ],
    inventoryOptionalColumns: ["floor_price", "oem_map_price", "stock_number", "trim", "mileage", "color", "image_url"],
    inventoryRequiredColumns: ["vin", "year", "make", "model", "price"],
    inventoryHelpText:
      "Optional price columns: floor_price (AI never goes below) and oem_map_price (brand MAP). min_price still works as an alias for floor_price.",
    soldColumns: ["buyer_name", "buyer_phone", "vin", "sold_date"],
    soldRequiredColumns: ["buyer_name", "buyer_phone", "vin", "sold_date"],
  };
}

async function getCsvHub(dealershipId) {
  const overview = await getOverview(dealershipId);
  const { listVerifiedSold } = require("./soldAttributionService");
  const verifiedSold = await listVerifiedSold(dealershipId, { page: 1, limit: 50 });
  return {
    pageTitle: "CSV Hub",
    description: "Inventory / Old leads / Sold — upload only these three files.",
    blocks: [
      {
        key: "inventory",
        title: "Inventory",
        requiredColumns: overview.inventoryRequiredColumns,
        optionalColumns: overview.inventoryOptionalColumns,
        columns: overview.inventoryColumns,
        helpText: overview.inventoryHelpText,
        notes: [
          "Optional: floor_price — lowest price AI may quote",
          "Optional: oem_map_price — OEM / brand MAP price",
          "min_price still accepted as an alias for floor_price",
        ],
        sampleUrl: overview.sampleInventoryUrl,
        uploadUrl: overview.uploadInventoryUrl,
      },
      {
        key: "old_leads",
        title: "Old leads",
        requiredColumns: overview.leadRequiredColumns,
        columns: overview.leadColumns,
        sampleUrl: overview.sampleLeadsUrl,
        uploadUrl: overview.uploadLeadsUrl,
        notes: [
          "Consent columns required to text",
          "No consent = imported but no text",
          "Outreach: 2 msgs/sec, 8 AM–9 PM only",
        ],
      },
      {
        key: "sold",
        title: "Sold",
        requiredColumns: overview.soldRequiredColumns,
        columns: overview.soldColumns,
        sampleUrl: overview.sampleSoldUrl,
        uploadUrl: overview.uploadSoldUrl,
      },
    ],
    // Step 4: bottom of CSV Hub — Verified Sold Cars ($31 log), this dealer only.
    verifiedSold: {
      title: "Verified Sold Cars",
      description: verifiedSold.description,
      columns: [
        { key: "soldDate", label: "Sold Date" },
        { key: "buyerName", label: "Buyer Name" },
        { key: "buyerPhone", label: "Phone" },
        { key: "vin", label: "VIN" },
        { key: "vehicleTitle", label: "Vehicle" },
        { key: "attributionSource", label: "Source" },
        { key: "feeUsd", label: "$31 Fee" },
      ],
      listUrl: overview.verifiedSoldUrl,
      exportUrl: overview.verifiedSoldExportUrl,
      total: verifiedSold.total,
      totalFee: verifiedSold.totalFee,
      items: verifiedSold.items,
      soldCars: verifiedSold.soldCars,
      pagination: verifiedSold.pagination,
    },
    ...overview,
  };
}

async function uploadLeads(dealershipId, file) {
  const rows = rowsToObjects(fileText(file));
  if (!rows.length) throw new AppError("The leads CSV has no data rows", 400);
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];
  const rowReport = [];
  const outreachTargets = [];

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowNumber = index + 2;
    const name = cell(row, "name", "customer_name");
    const phone = normalizePhone(cell(row, "phone", "customer_phone"));
    const vehicle = cell(row, "vehicle_interest", "vehicle");
    if (!name || !phone || !vehicle) {
      skipped += 1;
      const reason = "missing name, phone, or vehicle_interest";
      errors.push(`Row ${rowNumber}: ${reason}`);
      rowReport.push(`Row ${rowNumber}: ${reason}`);
      continue;
    }
    const email = cell(row, "email", "customer_email");
    const tradeIn = cell(row, "trade_in", "tradein");
    const consent = parseCsvConsent(row);
    const match = await Lead.findByPhone(dealershipId, phone);
    let leadId = match?.id || null;
    if (match) {
      await Lead.update(match.id, {
        ...match,
        customerName: name,
        customerPhone: phone,
        customerEmail: email || match.customerEmail,
        vehicle,
        tradeIn: tradeIn || match.tradeIn,
        source: match.source || "Aged_CSV",
        ...consent.data,
      });
      updated += 1;
      leadId = match.id;
    } else {
      const createdLead = await Lead.create({
        customerName: name,
        customerPhone: phone,
        customerEmail: email || null,
        vehicle,
        tradeIn: tradeIn || null,
        dealershipId,
        source: "Aged_CSV",
        pipeline: "DEALERSHIP",
        status: "NEW",
        score: 50,
        tier: "Tier C",
        ...consent.data,
      });
      created += 1;
      leadId = createdLead?.id || createdLead?.leadId || null;
      if (!leadId) {
        const again = await Lead.findByPhone(dealershipId, phone);
        leadId = again?.id || null;
      }
    }
    if (!consent.valid) {
      rowReport.push(`Row ${rowNumber}: ${consent.reason}, imported but texting blocked`);
    } else if (leadId) {
      outreachTargets.push({
        leadId,
        phone,
        customerName: name,
        vehicle,
      });
      rowReport.push(`Row ${rowNumber}: ok — consent valid, outreach queued`);
    }
  }

  const { queueOldLeadOutreach } = require("./csvLeadOutreachService");
  const outreach = await queueOldLeadOutreach(dealershipId, outreachTargets);

  const overview = await getOverview(dealershipId);
  return {
    message: `Leads uploaded. ${created} new, ${updated} updated, ${skipped} skipped. ${outreach.outreachMessage}`,
    created,
    updated,
    skipped,
    errors: errors.slice(0, 20),
    rowReport,
    ...outreach,
    ...overview,
  };
}

async function uploadInventory(dealershipId, file) {
  const fileBuffer = file?.buffer;
  const rows = rowsToObjects(fileText(file));
  if (!rows.length) throw new AppError("The inventory CSV has no data rows", 400);
  let created = 0;
  let updated = 0;
  let skipped = 0;
  let quarantined = 0;
  const rowReport = [];

  // Step 15: batch so bad rows become Super Admin PQC / insider alerts
  const {
    beginPortalInventoryBatch,
    finishPortalInventoryBatch,
    insertQuarantineRow,
    suspiciousPrice,
    findActivePrice,
  } = require("./inventorySecurityIngest");
  const { batchId } = await beginPortalInventoryBatch(
    dealershipId,
    fileBuffer || Buffer.from(""),
    file?.originalname || "inventory.csv"
  );

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowNumber = index + 2;
    const vin = cell(row, "vin").toUpperCase();
    const year = Number(cell(row, "year")) || null;
    const make = cell(row, "make");
    const model = cell(row, "model");
    const priceRaw = cell(row, "price");
    const price = Number(String(priceRaw).replace(/[^0-9.]/g, ""));
    const stockNumber = cell(row, "stock_number", "stock");
    const trim = cell(row, "trim");
    const vehicleName = [year, make, model, trim].filter(Boolean).join(" ") || vin || "Unknown";

    if (!vin || !year || !make || !model || !(price > 0)) {
      const codes = [];
      if (!vin) codes.push("INVALID_VIN_FORMAT");
      if (!(price > 0)) codes.push("INVALID_PRICE");
      if (!year || !make || !model) codes.push("MISSING_REQUIRED");
      await insertQuarantineRow({
        dealershipId,
        batchId,
        vin: vin || null,
        stockNumber: stockNumber || null,
        vehicle: vehicleName,
        uploadedPrice: Number.isFinite(price) && price > 0 ? price : null,
        activePrice: null,
        sourceName: file?.originalname || "inventory.csv",
        codes: codes.length ? codes : ["MISSING_REQUIRED"],
        payload: { year, make, model, price },
      });
      quarantined += 1;
      skipped += 1;
      rowReport.push(
        `Row ${rowNumber}: quarantined — ${codes.join(", ") || "missing fields"}`
      );
      continue;
    }

    const color = cell(row, "color");
    const mileageRaw = cell(row, "mileage", "miles");
    const mileage = mileageRaw ? Number(String(mileageRaw).replace(/[^0-9]/g, "")) : null;
    // Step 11: floor_price (preferred) / min_price alias → min_price column
    const floorRaw = cell(row, "floor_price", "floor", "min_price");
    const floorParsed = floorRaw
      ? Number(String(floorRaw).replace(/[^0-9.]/g, ""))
      : null;
    const minPrice =
      Number.isFinite(floorParsed) && floorParsed > 0 ? floorParsed : null;
    // Step 11: optional oem_map_price
    const mapRaw = cell(row, "oem_map_price", "map_price", "oem_map", "map");
    const mapParsed = mapRaw
      ? Number(String(mapRaw).replace(/[^0-9.]/g, ""))
      : null;
    const oemMapPrice =
      Number.isFinite(mapParsed) && mapParsed > 0 ? mapParsed : null;

    let existing = await MerchandisingVehicle.findById(vin, dealershipId);
    if (!existing && stockNumber) {
      existing = await MerchandisingVehicle.findById(stockNumber, dealershipId);
    }

    const activePrice = await findActivePrice(dealershipId, vin, make, model, year);
    if (suspiciousPrice(price, activePrice)) {
      await insertQuarantineRow({
        dealershipId,
        batchId,
        vin,
        stockNumber: stockNumber || null,
        vehicle: vehicleName,
        uploadedPrice: price,
        activePrice: activePrice || null,
        sourceName: file?.originalname || "inventory.csv",
        codes: ["SUSPICIOUS_PRICE"],
        payload: { year, make, model, price, mileage },
      });
      quarantined += 1;
      skipped += 1;
      rowReport.push(
        `Row ${rowNumber}: quarantined — unusual price $${price} (held for Super Admin)`
      );
      continue;
    }

    const payload = {
      dealershipId,
      stockNumber: stockNumber || existing?.stockNumber || undefined,
      vin,
      year,
      make,
      model,
      trim: trim || existing?.trim || null,
      color: color || existing?.color || null,
      mileage: Number.isFinite(mileage) ? mileage : existing?.mileage ?? null,
      vehicle: vehicleName,
      price,
      minPrice: minPrice != null ? minPrice : existing?.minPrice ?? null,
      floorPrice: minPrice != null ? minPrice : existing?.floorPrice ?? null,
      oemMapPrice: oemMapPrice != null ? oemMapPrice : existing?.oemMapPrice ?? null,
      status: ["SOLD", "REMOVED"].includes(String(existing?.status || "").toUpperCase())
        ? "LIVE"
        : existing?.status || "LIVE",
    };
    let savedVehicle = null;
    if (existing && existing.dealershipId === dealershipId) {
      savedVehicle = await MerchandisingVehicle.update(existing.id, payload);
      updated += 1;
    } else {
      try {
        savedVehicle = await MerchandisingVehicle.create(payload);
        created += 1;
      } catch (err) {
        if (err.code === "ER_DUP_ENTRY") {
          skipped += 1;
          rowReport.push(`Row ${rowNumber}: duplicate vin/stock — skipped`);
          continue;
        }
        throw err;
      }
    }
    const imageUrl = cell(row, "image_url", "image", "photo_url", "photo");
    if (savedVehicle?.id && imageUrl) {
      await MerchandisingVehicle.upsertPrimaryImage(savedVehicle.id, imageUrl);
    }
    const action =
      existing && existing.dealershipId === dealershipId ? "updated" : "created";
    rowReport.push(`Row ${rowNumber}: ok — ${action} ${vin}`);
  }

  // STEP B: VINs present in this feed stay active; missing ones → vanished queue
  const acceptedVins = rows
    .map((row) => cell(row, "vin").toUpperCase())
    .filter(Boolean);
  let vanishedSync = null;
  try {
    const { syncVanishedOnInventoryUpload } = require("./vanishedInventoryService");
    vanishedSync = await syncVanishedOnInventoryUpload(dealershipId, acceptedVins);
  } catch (err) {
    console.error("[VANISHED] sync on inventory upload failed:", err.message);
  }

  await finishPortalInventoryBatch(batchId, {
    total: rows.length,
    accepted: created + updated,
    quarantined,
    duplicates: 0,
  });

  const overview = await getOverview(dealershipId);
  return {
    message: `Inventory uploaded. ${created} new, ${updated} updated, ${skipped} skipped${
      quarantined ? `, ${quarantined} quarantined` : ""
    }.`,
    created,
    updated,
    skipped,
    quarantined,
    batchId,
    vanishedSync,
    securityAlertsUrl: "/api/super-admin/billing/security-alerts",
    rowReport,
    ...overview,
  };
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function parseSoldDate(raw) {
  const text = String(raw || "").trim();
  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${pad2(iso[2])}-${pad2(iso[3])}`;
  const us = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (us) return `${us[3]}-${pad2(us[1])}-${pad2(us[2])}`;
  return "";
}

function normalizeVin(raw) {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 17);
}

function todayStamp() {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function mapCharge(row) {
  if (!row) return null;
  return {
    id: row.id,
    leadId: row.lead_id || null,
    buyerName: row.buyer_name,
    buyerPhone: row.buyer_phone,
    vin: row.vin || "",
    soldDate: row.sold_date,
    amount: Number(row.amount) || CHARGE_AMOUNT,
    source: row.source,
    createdAt: row.created_at,
  };
}

async function countCharges(dealershipId) {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total FROM model31_charges WHERE dealership_id = ?`,
    [dealershipId]
  );
  return Number(rows[0]?.total) || 0;
}

async function findAiLeadByPhone(dealershipId, phone) {
  const digits = String(phone || "").replace(/\D/g, "").slice(-10);
  if (!phone && digits.length !== 10) return null;
  const [rows] = await pool.query(
    `SELECT l.id
     FROM leads l
     WHERE l.dealership_id = ?
       AND (
         l.customer_phone = ?
         OR (? <> '' AND RIGHT(REPLACE(REPLACE(REPLACE(l.customer_phone, '+', ''), '-', ''), ' ', ''), 10) = ?)
       )
       AND EXISTS (
         SELECT 1 FROM conversation_messages cm
         WHERE cm.lead_id = l.id AND cm.sender_type IN ('CUSTOMER', 'AI')
       )
     ORDER BY l.updated_at DESC
     LIMIT 1`,
    [dealershipId, phone || "", digits, digits]
  );
  if (!rows[0]) return null;
  return Lead.findById(rows[0].id);
}

async function addCharge({
  dealershipId,
  lead,
  buyerName,
  buyerPhone,
  vin,
  soldDate,
  source,
  vehicleTitle = "",
  stockNumber = "",
}) {
  const id = `chg_${randomUUID().slice(0, 8)}`;
  const { recordSoldAttribution, SOURCES } = require("./soldAttributionService");
  let charged = false;
  let duplicate = false;
  try {
    await pool.query(
      `INSERT INTO model31_charges
        (id, dealership_id, lead_id, buyer_name, buyer_phone, vin, sold_date, amount, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        dealershipId,
        lead.id,
        buyerName || lead.customerName,
        buyerPhone || lead.customerPhone,
        vin || "",
        soldDate,
        CHARGE_AMOUNT,
        source,
      ]
    );
    charged = true;
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      duplicate = true;
    } else {
      throw err;
    }
  }

  // Step 2: every sold path also writes sold_attribution_log (never twice per VIN).
  const attrSource =
    String(source || "").toUpperCase() === "SOLD_FILE"
      ? SOURCES.SOLD_FILE
      : SOURCES.MARK_SOLD;
  await recordSoldAttribution({
    dealershipId,
    vin,
    stockNumber: stockNumber || "",
    vehicleTitle: vehicleTitle || lead.vehicle || "",
    buyerName: buyerName || lead.customerName,
    buyerPhone: buyerPhone || lead.customerPhone,
    attributionSource: attrSource,
    soldAt: soldDate,
    leadId: lead?.id || null,
  });

  // STEP 10: any billed sale bumps signal/win tallies (once per lead)
  try {
    const { recordSoldWinTallies } = require("./brain/feedbackLearner");
    await recordSoldWinTallies({
      dealershipId,
      leadId: lead?.id || null,
      lead,
    });
  } catch (err) {
    console.error("[BRAIN] charge tally failed:", err.message);
  }

  if (String(lead.status || "").toUpperCase() !== "CLOSED") {
    await Lead.updateStatus(lead.id, "CLOSED");
  }
  return { charged, duplicate };
}

async function listCharges(dealershipId, query = {}) {
  const safePage = Math.max(1, Number(query.page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(query.limit) || 10));
  const offset = (safePage - 1) * safeLimit;
  const total = await countCharges(dealershipId);
  const [rows] = await pool.query(
    `SELECT id, dealership_id, lead_id, buyer_name, buyer_phone, vin,
            DATE_FORMAT(sold_date, '%Y-%m-%d') AS sold_date,
            amount, source, created_at
     FROM model31_charges
     WHERE dealership_id = ?
     ORDER BY sold_date DESC, created_at DESC
     LIMIT ? OFFSET ?`,
    [dealershipId, safeLimit, offset]
  );
  return {
    charges: rows.map(mapCharge),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / safeLimit),
    },
  };
}

async function uploadSold(dealershipId, file) {
  const rows = rowsToObjects(fileText(file));
  if (!rows.length) throw new AppError("The sold CSV has no data rows", 400);
  let charged = 0;
  let skipped = 0;
  let duplicates = 0;
  const rowReport = [];

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowNumber = index + 2;
    const name = cell(row, "buyer_name", "name", "customer_name");
    const phone = normalizePhone(cell(row, "buyer_phone", "phone", "customer_phone"));
    const vin = normalizeVin(cell(row, "vin"));
    const soldDate = parseSoldDate(cell(row, "sold_date", "sale_date", "date"));
    if (!name || !phone || !vin || !soldDate) {
      skipped += 1;
      rowReport.push(`Row ${rowNumber}: missing buyer_name, buyer_phone, vin, or sold_date`);
      continue;
    }
    const lead = await findAiLeadByPhone(dealershipId, phone);
    if (!lead) {
      skipped += 1;
      rowReport.push(`Row ${rowNumber}: no matching AI/conversation lead for phone — skipped`);
      continue;
    }
    let vehicleTitle = "";
    let stockNumber = "";
    try {
      const { optOutPhone, markVehicleSold } = require("./smsSoldCommandService");
      await optOutPhone(dealershipId, phone);
      if (vin) {
        const vehicle = await markVehicleSold(dealershipId, vin);
        vehicleTitle = vehicle?.vehicle || "";
        stockNumber = vehicle?.stockNumber || "";
      }
    } catch (err) {
      console.error("[CRM] Sold suppress failed:", err.message);
    }
    const result = await addCharge({
      dealershipId,
      lead,
      buyerName: name,
      buyerPhone: phone,
      vin,
      stockNumber,
      vehicleTitle,
      soldDate,
      source: "SOLD_FILE",
    });
    if (result.duplicate) {
      duplicates += 1;
      rowReport.push(`Row ${rowNumber}: already billed — $31 not charged again`);
    } else if (result.charged) {
      charged += 1;
      rowReport.push(`Row ${rowNumber}: ok — $31 charged, vehicle removed from Billboard`);
    } else {
      skipped += 1;
      rowReport.push(`Row ${rowNumber}: skipped`);
    }
  }

  const list = await listCharges(dealershipId, { page: 1, limit: 10 });
  return {
    message: `Sold file uploaded. ${charged} $31 charge${charged === 1 ? "" : "s"}, ${duplicates} already billed, ${skipped} skipped.`,
    charged,
    duplicates,
    skipped,
    amount: CHARGE_AMOUNT,
    rowReport,
    ...list,
  };
}

async function resolveVinForLead(dealershipId, lead) {
  const { normalizeVin: attrVin } = require("./soldAttributionService");
  const fromVehicle = attrVin(lead?.vehicle) || normalizeVin(lead?.vehicle);
  if (fromVehicle.length >= 11) {
    return { vin: fromVehicle.slice(0, 32), stockNumber: "", title: lead.vehicle || "" };
  }

  // Try match inventory by stock / vin tokens in the vehicle interest text.
  const token = String(lead?.vehicle || "")
    .trim()
    .toUpperCase();
  if (token) {
    const car = await MerchandisingVehicle.findById(token, dealershipId);
    if (car && car.dealershipId === dealershipId) {
      return {
        vin: (attrVin(car.vin) || normalizeVin(car.vin) || "").slice(0, 32),
        stockNumber: car.stockNumber || "",
        title: car.vehicle || token,
      };
    }
  }
  return {
    vin: fromVehicle.length >= 8 ? fromVehicle.slice(0, 32) : "",
    stockNumber: "",
    title: lead?.vehicle || "",
  };
}

async function markSold(dealershipId, leadId) {
  const lead = await Lead.findById(leadId);
  if (!lead || lead.dealershipId !== dealershipId) {
    throw new AppError("Lead not found", 404);
  }
  const { recordSoldAttribution, SOURCES } = require("./soldAttributionService");
  const resolved = await resolveVinForLead(dealershipId, lead);

  if (String(lead.status).toUpperCase() === "CLOSED") {
    // Still ensure attribution row exists (idempotent) for already-sold leads.
    const existingAttr = await recordSoldAttribution({
      dealershipId,
      vin: resolved.vin,
      stockNumber: resolved.stockNumber,
      vehicleTitle: resolved.title,
      buyerName: lead.customerName,
      buyerPhone: lead.customerPhone,
      attributionSource: SOURCES.MARK_SOLD,
      soldAt: todayStamp(),
      leadId: lead.id,
    });
    return {
      message: "Already marked sold — $31 was not charged again",
      alreadySold: true,
      charged: false,
      duplicate: true,
      amount: 0,
      sha256Fingerprint: existingAttr.sha256Fingerprint || existingAttr.fingerprint || null,
      fingerprint: existingAttr.sha256Fingerprint || existingAttr.fingerprint || null,
      attributionId: existingAttr.id || null,
      lead: bdcLead(lead),
    };
  }
  const updated = await Lead.updateStatus(leadId, "CLOSED");
  let charged = false;
  let duplicate = false;
  let attribution = null;
  const aiLead = await findAiLeadByPhone(dealershipId, lead.customerPhone);
  if (aiLead && aiLead.id === lead.id) {
    const result = await addCharge({
      dealershipId,
      lead: updated,
      buyerName: updated.customerName,
      buyerPhone: updated.customerPhone,
      vin: resolved.vin,
      stockNumber: resolved.stockNumber,
      vehicleTitle: resolved.title,
      soldDate: todayStamp(),
      source: "MARK_SOLD",
    });
    charged = Boolean(result?.charged);
    duplicate = Boolean(result?.duplicate);
    // addCharge already writes attribution; re-read fingerprint idempotently
    attribution = await recordSoldAttribution({
      dealershipId,
      vin: resolved.vin,
      stockNumber: resolved.stockNumber,
      vehicleTitle: resolved.title,
      buyerName: updated.customerName,
      buyerPhone: updated.customerPhone,
      attributionSource: SOURCES.MARK_SOLD,
      soldAt: todayStamp(),
      leadId: updated.id,
    });
  } else {
    // Non-AI lead: still log $31 attribution (never twice).
    attribution = await recordSoldAttribution({
      dealershipId,
      vin: resolved.vin,
      stockNumber: resolved.stockNumber,
      vehicleTitle: resolved.title,
      buyerName: updated.customerName,
      buyerPhone: updated.customerPhone,
      attributionSource: SOURCES.MARK_SOLD,
      soldAt: todayStamp(),
      leadId: updated.id,
    });
    duplicate = Boolean(attribution.duplicate);
  }
  // STEP 2 pillar 4: outcome log — sold + buyer type
  try {
    const { recordSoldOutcome } = require("./brain/outcomeFeedbackService");
    await recordSoldOutcome({
      dealershipId,
      leadId: updated.id,
      buyerPath: updated.buyerTier || "REGULAR",
      notes: charged ? "sold_charged" : duplicate ? "sold_duplicate" : "sold",
    });
  } catch (err) {
    console.error("[BRAIN] sold outcome log failed:", err.message);
  }

  // STEP 10: sell a car → signal + win tallies go up
  // Use pre-close lead fields (status/trade/financing) so appointment etc. still count.
  let tally = null;
  try {
    const { recordSoldWinTallies } = require("./brain/feedbackLearner");
    tally = await recordSoldWinTallies({
      dealershipId,
      leadId: updated.id,
      lead: {
        ...updated,
        status: lead.status,
        tradeIn: updated.tradeIn || lead.tradeIn,
        financing: updated.financing || lead.financing,
        buyerTier: updated.buyerTier || lead.buyerTier,
      },
    });
  } catch (err) {
    console.error("[BRAIN] sold tally failed:", err.message);
  }

  return {
    message: charged
      ? "Lead marked sold — $31 charged"
      : duplicate
        ? "Lead marked sold — $31 already billed (not charged twice)"
        : "Lead marked sold",
    alreadySold: false,
    charged,
    duplicate,
    amount: charged ? 31 : 0,
    sha256Fingerprint: attribution?.sha256Fingerprint || attribution?.fingerprint || null,
    fingerprint: attribution?.sha256Fingerprint || attribution?.fingerprint || null,
    attributionId: attribution?.id || null,
    tallySignals: tally?.signals || [],
    tallyRecorded: Boolean(tally?.recorded),
    lead: bdcLead(updated),
  };
}

const SAMPLE_LEADS_CSV =
  "name,phone,email,vehicle_interest,trade_in,tcpa_consent_status,consent_timestamp,consent_source,consent_ip_or_signature\n" +
  "John Smith,+13057771234,john@gmail.com,Honda Accord,2015 Honda Civic,1,2026-11-20 10:30:00,web_form,203.0.113.10\n" +
  "Mary Lee,+13058885678,,Toyota RAV4,,,,\n";

const SAMPLE_INVENTORY_CSV =
  "vin,stock_number,year,make,model,trim,mileage,color,price,floor_price,oem_map_price,image_url\n" +
  "1HGCV1F3XPA000001,A1023,2023,Honda,Accord,LX,12500,Silver,24500,23000,23900,https://example.com/accord.jpg\n" +
  "2T3P1RFV5PW000002,T2047,2024,Toyota,RAV4,XLE,8200,Blue,29800,28500,29200,https://example.com/rav4.jpg\n" +
  "3FA6P0H70ER000003,,2022,Ford,Fusion,,,White,18900,17500,,https://example.com/fusion.jpg\n";

const SAMPLE_SOLD_CSV =
  "buyer_name,buyer_phone,vin,sold_date\n" +
  "John Smith,+13057771234,1HGCV1F3XPA000001,2026-11-21\n" +
  "Mary Lee,+13058885678,2T3P1RFV5PW000002,2026-11-21\n";

function sampleLeadsCsv() {
  return {
    filename: "sample-leads.csv",
    contentType: "text/csv; charset=utf-8",
    content: `\uFEFF${SAMPLE_LEADS_CSV}`,
  };
}

function sampleInventoryCsv() {
  return {
    filename: "sample-inventory.csv",
    contentType: "text/csv; charset=utf-8",
    content: `\uFEFF${SAMPLE_INVENTORY_CSV}`,
  };
}

function sampleSoldCsv() {
  return {
    filename: "sample-sold.csv",
    contentType: "text/csv; charset=utf-8",
    content: `\uFEFF${SAMPLE_SOLD_CSV}`,
  };
}

module.exports = {
  getOverview,
  getCsvHub,
  uploadLeads,
  uploadInventory,
  uploadSold,
  listCharges,
  markSold,
  sampleLeadsCsv,
  sampleInventoryCsv,
  sampleSoldCsv,
  headerKey,
  rowsToObjects,
  cell,
  listVerifiedSold: (...args) =>
    require("./soldAttributionService").listVerifiedSold(...args),
  exportVerifiedSoldCsv: (...args) =>
    require("./soldAttributionService").exportVerifiedSoldCsv(...args),
};
