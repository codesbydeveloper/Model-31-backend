const { randomUUID } = require("crypto");
const pool = require("../config/database");

const STATUS_LABELS = {
  NEEDS_PHOTOS: "Needs Photos",
  PROCESSED: "Processed",
  LIVE: "Live",
  SOLD: "Sold",
  REMOVED: "Removed",
};

const STATUS_ALIASES = {
  NEEDS_PHOTOS: "NEEDS_PHOTOS",
  PROCESSED: "PROCESSED",
  LIVE: "LIVE",
  SOLD: "SOLD",
  REMOVED: "REMOVED",
  "NEEDS PHOTOS": "NEEDS_PHOTOS",
};

function normalizeStatus(value, fallback = "NEEDS_PHOTOS") {
  if (!value) return fallback;
  const key = String(value).trim().toUpperCase().replace(/-/g, " ");
  if (STATUS_ALIASES[key]) return STATUS_ALIASES[key];
  const underscored = key.replace(/ /g, "_");
  if (STATUS_ALIASES[underscored]) return STATUS_ALIASES[underscored];
  return null;
}

function daysInStock(arrivedAt) {
  if (!arrivedAt) return 0;
  const start = arrivedAt instanceof Date ? arrivedAt : new Date(arrivedAt);
  if (Number.isNaN(start.getTime())) return 0;
  const today = new Date();
  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.max(0, Math.floor((todayUtc - startUtc) / 86400000));
}

function arrivedFromDays(days) {
  const n = Math.max(0, Number(days) || 0);
  const d = new Date();
  d.setDate(d.getDate() - n);
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function mapVehicle(row, dealershipName = "") {
  if (!row) return null;
  const status = normalizeStatus(row.status) || "NEEDS_PHOTOS";
  const days = daysInStock(row.arrived_at);
  const year = row.year === null || row.year === undefined ? null : Number(row.year);
  const make = row.make || "";
  const model = row.model || "";
  const vehicle =
    row.vehicle ||
    [year, make, model].filter(Boolean).join(" ").trim();
  const name = dealershipName || row.dealership_name || "";

  return {
    id: row.id,
    dealershipId: row.dealership_id || null,
    dealershipName: name,
    stockNumber: row.stock_number,
    vin: row.vin || "",
    year,
    make,
    model,
    trim: row.trim || "",
    mileage: row.mileage === null || row.mileage === undefined ? null : Number(row.mileage),
    color: row.color || "",
    vehicle,
    price: Number(row.price) || 0,
    minPrice: row.min_price === null || row.min_price === undefined ? null : Number(row.min_price),
    // Step 11: floor_price aliases min_price; oem_map_price is separate
    floorPrice: row.min_price === null || row.min_price === undefined ? null : Number(row.min_price),
    oemMapPrice:
      row.oem_map_price === null || row.oem_map_price === undefined
        ? null
        : Number(row.oem_map_price),
    daysInStock: days,
    photos: Number(row.photos_count) || 0,
    status,
    statusLabel: STATUS_LABELS[status] || status,
    aged: days >= 21,
    action: "Open",
    subtitle: name
      ? `${row.stock_number} · ${name}`
      : row.stock_number,
    listing: {
      stockNumber: row.stock_number,
      vin: row.vin || "",
      year,
      make,
      model,
      trim: row.trim || "",
      mileage: row.mileage === null || row.mileage === undefined ? null : Number(row.mileage),
      color: row.color || "",
      price: Number(row.price) || 0,
      minPrice: row.min_price === null || row.min_price === undefined ? null : Number(row.min_price),
      floorPrice: row.min_price === null || row.min_price === undefined ? null : Number(row.min_price),
      oemMapPrice:
        row.oem_map_price === null || row.oem_map_price === undefined
          ? null
          : Number(row.oem_map_price),
      daysInStock: days,
      photos: Number(row.photos_count) || 0,
      merchStatus: STATUS_LABELS[status] || status,
    },
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

const SELECT_VEHICLE = `
  SELECT v.*, d.name AS dealership_name
  FROM merchandising_vehicles v
  LEFT JOIN dealerships d ON d.id = v.dealership_id
`;

async function findById(id, dealershipId) {
  if (!id) return null;
  const where = ["(v.id = ? OR v.stock_number = ? OR v.vin = ?)"];
  const params = [id, id, id];
  if (dealershipId) {
    where.push("v.dealership_id = ?");
    params.push(dealershipId);
  }
  const [rows] = await pool.query(
    `${SELECT_VEHICLE} WHERE ${where.join(" AND ")} LIMIT 1`,
    params
  );
  return withImages(mapVehicle(rows[0]));
}

async function nextId() {
  const [rows] = await pool.query(
    `SELECT MAX(CAST(SUBSTRING(id, 7) AS UNSIGNED)) AS max_n
     FROM merchandising_vehicles
     WHERE id LIKE 'inv_m_%'`
  );
  const next = (Number(rows[0]?.max_n) || 0) + 1;
  return `inv_m_${String(next).padStart(2, "0")}`;
}

async function nextStockNumber(dealershipId) {
  const [rows] = await pool.query(
    `SELECT MAX(CAST(SUBSTRING(stock_number, 4) AS UNSIGNED)) AS max_n
     FROM merchandising_vehicles
     WHERE dealership_id = ? AND stock_number LIKE 'ST-%'`,
    [dealershipId]
  );
  const next = (Number(rows[0]?.max_n) || 4411) + 1;
  return `ST-${next}`;
}

async function listByDealership(dealershipId, query = {}) {
  const where = ["v.dealership_id = ?"];
  const params = [dealershipId];

  if (query.status) {
    const statuses = String(query.status)
      .split(",")
      .map((s) => normalizeStatus(s.trim()))
      .filter(Boolean);
    if (statuses.length === 1) {
      where.push("v.status = ?");
      params.push(statuses[0]);
    } else if (statuses.length > 1) {
      where.push(`v.status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
  }

  if (query.aged === true || query.aged === "true" || query.aged === "1") {
    where.push("DATEDIFF(CURDATE(), v.arrived_at) >= 21");
  }

  if (query.search) {
    where.push(
      "(v.id LIKE ? OR v.stock_number LIKE ? OR v.vehicle LIKE ? OR v.vin LIKE ? OR v.make LIKE ? OR v.model LIKE ?)"
    );
    const like = `%${query.search}%`;
    params.push(like, like, like, like, like, like);
  }

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM merchandising_vehicles v WHERE ${where.join(" AND ")}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;
  const safePage = Math.max(1, Number(query.page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const offset = (safePage - 1) * safeLimit;
  const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

  const [rows] = await pool.query(
    `${SELECT_VEHICLE} WHERE ${where.join(" AND ")}
     ORDER BY v.updated_at DESC
     LIMIT ${safeLimit} OFFSET ${offset}`,
    params
  );

  return {
    vehicles: await withImagesList(rows.map((row) => mapVehicle(row))),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
  };
}

async function listAll(query = {}) {
  const where = [];
  const params = [];

  if (query.status) {
    where.push("v.status = ?");
    params.push(query.status);
  }
  if (query.dealership && query.dealership !== "All dealerships") {
    where.push("d.name = ?");
    params.push(query.dealership);
  }
  if (query.make && query.make !== "All makes") {
    where.push("v.make = ?");
    params.push(query.make);
  }
  if (query.search) {
    where.push(
      "(v.id LIKE ? OR v.stock_number LIKE ? OR v.vehicle LIKE ? OR v.vin LIKE ? OR v.make LIKE ? OR v.model LIKE ? OR d.name LIKE ?)"
    );
    const like = `%${query.search}%`;
    params.push(like, like, like, like, like, like, like);
  }
  if (query.minPrice !== undefined && query.minPrice !== null && query.minPrice !== "") {
    where.push("v.price >= ?");
    params.push(Number(query.minPrice));
  }
  if (query.maxPrice !== undefined && query.maxPrice !== null && query.maxPrice !== "") {
    where.push("v.price <= ?");
    params.push(Number(query.maxPrice));
  }
  if (query.priceAbove !== undefined && query.priceAbove !== null && query.priceAbove !== "") {
    where.push("v.price > ?");
    params.push(Number(query.priceAbove));
  }

  const whereSql = where.length ? where.join(" AND ") : "1 = 1";
  const fromSql = `FROM merchandising_vehicles v LEFT JOIN dealerships d ON d.id = v.dealership_id`;

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total ${fromSql} WHERE ${whereSql}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;
  const safePage = Math.max(1, Number(query.page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(query.limit) || 8));
  const offset = (safePage - 1) * safeLimit;
  const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

  const [rows] = await pool.query(
    `${SELECT_VEHICLE} WHERE ${whereSql}
     ORDER BY v.updated_at DESC
     LIMIT ${safeLimit} OFFSET ${offset}`,
    params
  );

  return {
    vehicles: await withImagesList(rows.map((row) => mapVehicle(row))),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
  };
}

async function overviewCounts() {
  const [rows] = await pool.query(
    `SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'LIVE' THEN 1 ELSE 0 END) AS live,
      SUM(CASE WHEN status = 'PROCESSED' THEN 1 ELSE 0 END) AS processed,
      SUM(CASE WHEN status = 'NEEDS_PHOTOS' THEN 1 ELSE 0 END) AS needs_photos,
      SUM(CASE WHEN DATEDIFF(CURDATE(), arrived_at) >= 90 THEN 1 ELSE 0 END) AS aged
     FROM merchandising_vehicles`
  );
  const row = rows[0] || {};
  return {
    total: Number(row.total) || 0,
    live: Number(row.live) || 0,
    processed: Number(row.processed) || 0,
    needsPhotos: Number(row.needs_photos) || 0,
    aged: Number(row.aged) || 0,
  };
}

async function distinctMakes() {
  const [rows] = await pool.query(
    `SELECT DISTINCT make FROM merchandising_vehicles
     WHERE make IS NOT NULL AND make <> ''
     ORDER BY make ASC`
  );
  return rows.map((row) => row.make);
}

async function create(data) {
  const id = data.id || (await nextId());
  const stockNumber = data.stockNumber || (await nextStockNumber(data.dealershipId));
  const arrivedAt =
    data.arrivedAt || arrivedFromDays(data.daysInStock);
  const minPrice =
    data.minPrice !== undefined
      ? data.minPrice
      : data.floorPrice !== undefined
        ? data.floorPrice
        : null;
  const oemMapPrice =
    data.oemMapPrice !== undefined
      ? data.oemMapPrice
      : data.oem_map_price !== undefined
        ? data.oem_map_price
        : null;

  await pool.query(
    `INSERT INTO merchandising_vehicles
      (id, dealership_id, stock_number, vin, year, make, model, trim, mileage, color, vehicle, price, min_price, oem_map_price, photos_count, status, arrived_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      data.dealershipId,
      stockNumber,
      data.vin || null,
      data.year || null,
      data.make || null,
      data.model || null,
      data.trim || null,
      data.mileage === undefined || data.mileage === null || data.mileage === ""
        ? null
        : Number(data.mileage),
      data.color || null,
      data.vehicle ||
        [data.year, data.make, data.model].filter(Boolean).join(" ").trim(),
      data.price || 0,
      minPrice === undefined || minPrice === null || minPrice === ""
        ? null
        : minPrice,
      oemMapPrice === undefined || oemMapPrice === null || oemMapPrice === ""
        ? null
        : oemMapPrice,
      data.photos || data.photosCount || 0,
      data.status || "NEEDS_PHOTOS",
      arrivedAt,
    ]
  );
  return findById(id, data.dealershipId);
}

async function update(id, data) {
  const existing = await findById(id);
  if (!existing) return null;
  const arrivedAt =
    data.arrivedAt !== undefined
      ? data.arrivedAt
      : data.daysInStock !== undefined
        ? arrivedFromDays(data.daysInStock)
        : arrivedFromDays(existing.daysInStock);
  const nextMinPrice =
    data.minPrice !== undefined
      ? data.minPrice
      : data.floorPrice !== undefined
        ? data.floorPrice
        : existing.minPrice;
  const nextOemMapPrice =
    data.oemMapPrice !== undefined
      ? data.oemMapPrice
      : data.oem_map_price !== undefined
        ? data.oem_map_price
        : existing.oemMapPrice;

  await pool.query(
    `UPDATE merchandising_vehicles SET
      stock_number = ?,
      vin = ?,
      year = ?,
      make = ?,
      model = ?,
      trim = ?,
      mileage = ?,
      color = ?,
      vehicle = ?,
      price = ?,
      min_price = ?,
      oem_map_price = ?,
      photos_count = ?,
      status = ?,
      arrived_at = ?,
      dealership_id = ?
     WHERE id = ?`,
    [
      data.stockNumber !== undefined ? data.stockNumber : existing.stockNumber,
      data.vin !== undefined ? data.vin : existing.vin,
      data.year !== undefined ? data.year : existing.year,
      data.make !== undefined ? data.make : existing.make,
      data.model !== undefined ? data.model : existing.model,
      data.trim !== undefined ? data.trim : existing.trim,
      data.mileage !== undefined ? data.mileage : existing.mileage,
      data.color !== undefined ? data.color : existing.color,
      data.vehicle !== undefined ? data.vehicle : existing.vehicle,
      data.price !== undefined ? data.price : existing.price,
      nextMinPrice === undefined || nextMinPrice === null || nextMinPrice === ""
        ? null
        : nextMinPrice,
      nextOemMapPrice === undefined || nextOemMapPrice === null || nextOemMapPrice === ""
        ? null
        : nextOemMapPrice,
      data.photos !== undefined
        ? data.photos
        : data.photosCount !== undefined
          ? data.photosCount
          : existing.photos,
      data.status !== undefined ? data.status : existing.status,
      arrivedAt,
      data.dealershipId !== undefined ? data.dealershipId : existing.dealershipId,
      existing.id,
    ]
  );
  return findById(
    existing.id,
    data.dealershipId !== undefined ? data.dealershipId : existing.dealershipId,
  );
}

async function getDashboardCounts(dealershipId) {
  const [rows] = await pool.query(
    `SELECT
      SUM(CASE WHEN status = 'NEEDS_PHOTOS' THEN 1 ELSE 0 END) AS needs_photos,
      SUM(CASE WHEN status = 'PROCESSED' THEN 1 ELSE 0 END) AS processed,
      SUM(CASE WHEN status = 'LIVE' THEN 1 ELSE 0 END) AS live,
      SUM(CASE WHEN DATEDIFF(CURDATE(), arrived_at) >= 21 THEN 1 ELSE 0 END) AS aged
     FROM merchandising_vehicles
     WHERE dealership_id = ?`,
    [dealershipId]
  );
  const row = rows[0] || {};
  return {
    needsPhotos: Number(row.needs_photos) || 0,
    processed: Number(row.processed) || 0,
    live: Number(row.live) || 0,
    aged: Number(row.aged) || 0,
  };
}

async function imagesByVehicleIds(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const [rows] = await pool.query(
    `SELECT id, vehicle_id, image_url, sort_order
     FROM merchandising_vehicle_images
     WHERE vehicle_id IN (${unique.map(() => "?").join(", ")})
     ORDER BY sort_order ASC, created_at ASC`,
    unique
  );
  const grouped = new Map();
  for (const row of rows) {
    const list = grouped.get(row.vehicle_id) || [];
    list.push({
      id: row.id,
      url: row.image_url,
      sortOrder: Number(row.sort_order) || 0,
    });
    grouped.set(row.vehicle_id, list);
  }
  return grouped;
}

function applyImages(vehicle, images) {
  if (!vehicle) return null;
  const list = images || [];
  return {
    ...vehicle,
    images: list,
    photos: list.length || vehicle.photos,
  };
}

async function withImages(vehicle) {
  if (!vehicle) return null;
  const grouped = await imagesByVehicleIds([vehicle.id]);
  return applyImages(vehicle, grouped.get(vehicle.id) || []);
}

async function withImagesList(vehicles) {
  const grouped = await imagesByVehicleIds(vehicles.map((vehicle) => vehicle.id));
  return vehicles.map((vehicle) => applyImages(vehicle, grouped.get(vehicle.id) || []));
}

async function addImages(vehicleId, urls) {
  const clean = urls.map((url) => String(url || "").trim()).filter(Boolean);
  if (!clean.length) return [];
  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM merchandising_vehicle_images WHERE vehicle_id = ?`,
    [vehicleId]
  );
  let order = Number(countRows[0]?.total) || 0;
  for (const url of clean) {
    order += 1;
    const id = `img_${randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO merchandising_vehicle_images (id, vehicle_id, image_url, sort_order)
       VALUES (?, ?, ?, ?)`,
      [id, vehicleId, url.slice(0, 500), order]
    );
  }
  await pool.query(
    `UPDATE merchandising_vehicles SET photos_count = ? WHERE id = ?`,
    [order, vehicleId]
  );
  return clean;
}

async function addImageIfMissing(vehicleId, rawUrl) {
  const url = String(rawUrl || "")
    .split(/[|;]/)[0]
    .trim()
    .slice(0, 500);
  if (!vehicleId || !/^https?:\/\//i.test(url)) return false;
  const existing = await listImageUrls(vehicleId);
  if (existing.includes(url)) return false;
  await addImages(vehicleId, [url]);
  return true;
}

async function upsertPrimaryImage(vehicleId, rawUrl) {
  const url = String(rawUrl || "")
    .split(/[|;]/)[0]
    .trim()
    .slice(0, 500);
  if (!vehicleId || !/^https?:\/\//i.test(url)) return false;
  await pool.query(
    `UPDATE merchandising_vehicle_images SET sort_order = sort_order + 1 WHERE vehicle_id = ?`,
    [vehicleId]
  );
  const [rows] = await pool.query(
    `SELECT id FROM merchandising_vehicle_images WHERE vehicle_id = ? AND image_url = ? LIMIT 1`,
    [vehicleId, url]
  );
  if (rows[0]) {
    await pool.query(
      `UPDATE merchandising_vehicle_images SET sort_order = 0 WHERE id = ?`,
      [rows[0].id]
    );
  } else {
    await pool.query(
      `INSERT INTO merchandising_vehicle_images (id, vehicle_id, image_url, sort_order)
       VALUES (?, ?, ?, 0)`,
      [`img_${randomUUID().slice(0, 8)}`, vehicleId, url]
    );
  }
  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM merchandising_vehicle_images WHERE vehicle_id = ?`,
    [vehicleId]
  );
  await pool.query(
    `UPDATE merchandising_vehicles SET photos_count = ? WHERE id = ?`,
    [Number(countRows[0]?.total) || 0, vehicleId]
  );
  return true;
}

async function deleteImage(vehicleId, imageId) {
  const [rows] = await pool.query(
    `SELECT id, image_url
     FROM merchandising_vehicle_images
     WHERE id = ? AND vehicle_id = ?
     LIMIT 1`,
    [imageId, vehicleId]
  );
  const image = rows[0];
  if (!image) return null;
  await pool.query(
    `DELETE FROM merchandising_vehicle_images WHERE id = ? AND vehicle_id = ?`,
    [imageId, vehicleId]
  );
  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM merchandising_vehicle_images WHERE vehicle_id = ?`,
    [vehicleId]
  );
  await pool.query(
    `UPDATE merchandising_vehicles SET photos_count = ? WHERE id = ?`,
    [Number(countRows[0]?.total) || 0, vehicleId]
  );
  return { id: image.id, url: image.image_url };
}

async function listImageUrls(vehicleId) {
  const [rows] = await pool.query(
    `SELECT image_url FROM merchandising_vehicle_images WHERE vehicle_id = ?`,
    [vehicleId]
  );
  return rows.map((row) => row.image_url);
}

async function deleteById(id, dealershipId) {
  const [result] = await pool.query(
    `DELETE FROM merchandising_vehicles WHERE id = ? AND dealership_id = ?`,
    [id, dealershipId]
  );
  return result.affectedRows > 0;
}

module.exports = {
  STATUS_LABELS,
  normalizeStatus,
  findById,
  listByDealership,
  listAll,
  overviewCounts,
  distinctMakes,
  create,
  update,
  addImages,
  addImageIfMissing,
  upsertPrimaryImage,
  deleteImage,
  listImageUrls,
  deleteById,
  getDashboardCounts,
  mapVehicle,
};
