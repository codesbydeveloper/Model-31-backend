const Dealership = require("../models/Dealership");
const AppError = require("../utils/AppError");

const STATUSES = ["Inactive", "Demo", "Live"];
const CONNECTION_STATUSES = ["Connected", "Partial", "Disconnected"];
const TIMEZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Phoenix",
];

function normalizeStatus(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "live" || raw === "active") return "Live";
  if (raw === "demo") return "Demo";
  if (raw === "inactive") return "Inactive";
  return "";
}

function readGroupTag(body, fallback) {
  const raw = body.groupTag !== undefined ? body.groupTag : body.group_tag;
  if (raw === undefined) return fallback === undefined ? null : fallback || null;
  const tag = String(raw || "").trim();
  if (tag.length > 64) {
    throw new AppError("groupTag must be 64 characters or less", 400);
  }
  return tag || null;
}

function validatePayload(body) {
  if (!body.name || String(body.name).trim() === "") {
    throw new AppError("Dealership Name is required", 400);
  }
  if (body.status) {
    const status = normalizeStatus(body.status);
    if (!status) {
      throw new AppError("status must be Inactive, Demo, or Live", 400);
    }
  }
  if (body.timezone && !TIMEZONES.includes(body.timezone)) {
    throw new AppError("Invalid timezone", 400);
  }
  if (body.crmStatus && !CONNECTION_STATUSES.includes(body.crmStatus)) {
    throw new AppError("crmStatus must be Connected, Partial, or Disconnected", 400);
  }
  if (body.socialStatus && !CONNECTION_STATUSES.includes(body.socialStatus)) {
    throw new AppError("socialStatus must be Connected, Partial, or Disconnected", 400);
  }
}

async function listDealerships(query) {
  const status = query.status ? normalizeStatus(query.status) : "";
  if (query.status && !status) {
    throw new AppError("status must be Inactive, Demo, or Live", 400);
  }
  const groupTag = String(query.groupTag || query.group_tag || query.group || "").trim();
  const { dealerships, pagination } = await Dealership.list({
    search: query.search || "",
    status,
    city: query.city || "",
    crmStatus: query.crmStatus || "",
    socialStatus: query.socialStatus || "",
    groupTag,
    includeArchived: query.includeArchived || query.include_archived,
    archived: query.archived,
    page: query.page,
    limit: query.limit,
  });
  const groupTags = await Dealership.listGroupTags();
  return { dealerships, pagination, statuses: STATUSES, groupTags };
}

async function listDealershipOptions() {
  const dealerships = await Dealership.listAllOptions();
  return {
    dealerships: [
      ...dealerships,
      { id: null, name: "Unassigned" },
    ],
    statuses: STATUSES,
  };
}

async function getDealership(id) {
  const dealership = await Dealership.findById(id);
  if (!dealership) {
    throw new AppError("Dealership not found", 404);
  }
  return dealership;
}

async function createDealership(body) {
  validatePayload(body);
  const existing = await Dealership.findByName(String(body.name).trim());
  if (existing) {
    throw new AppError("Dealership name already exists", 409);
  }
  return Dealership.create({
    ...body,
    name: String(body.name).trim(),
    status: normalizeStatus(body.status) || "Live",
    groupTag: readGroupTag(body, null),
  });
}

async function updateDealership(id, body) {
  const current = await getDealership(id);
  validatePayload({ ...current, ...body });
  const status =
    body.status !== undefined ? normalizeStatus(body.status) || current.status : current.status;
  return Dealership.update(id, {
    ...current,
    ...body,
    name: body.name ? String(body.name).trim() : current.name,
    brands: body.brands !== undefined ? body.brands : current.brands,
    status,
    groupTag: readGroupTag(body, current.groupTag),
  });
}

async function setDealershipStatus(id, status) {
  await getDealership(id);
  const next = normalizeStatus(status);
  if (!next) {
    throw new AppError("status must be Inactive, Demo, or Live", 400);
  }
  return Dealership.updateStatus(id, next);
}

async function archiveDealership(id) {
  await getDealership(id);
  return Dealership.archive(id);
}

async function unarchiveDealership(id) {
  await getDealership(id);
  return Dealership.unarchive(id);
}

module.exports = {
  STATUSES,
  listDealerships,
  listDealershipOptions,
  getDealership,
  createDealership,
  updateDealership,
  setDealershipStatus,
  archiveDealership,
  unarchiveDealership,
};
