const bcrypt = require("bcrypt");
const { randomUUID } = require("crypto");
const User = require("../models/User");
const Dealership = require("../models/Dealership");
const AppError = require("../utils/AppError");
const { ROLES, STATUSES } = require("../utils/constants");
const { toPublicUser } = require("./authService");
const {
  DEALER_CODE,
  ensureSalespersonRepCode,
  assignRepCodeToUser,
} = require("./billboardRepCodeService");

function formatUser(user) {
  const publicUser = toPublicUser(user);
  return {
    ...publicUser,
    dealershipId: user.dealershipId || null,
    dealership:
      user.dealershipName ||
      (user.role === "Super Admin" ? "Model 31 Corporate" : "Unassigned"),
    dealershipCode: DEALER_CODE,
    lastActive: user.lastActive || null,
    createdAt: user.createdAt || null,
  };
}

async function resolveDealershipId(dealershipId, dealership) {
  if (dealershipId === null || dealershipId === "" || dealershipId === "unassigned") {
    return null;
  }
  if (dealershipId) {
    const store = await Dealership.findById(dealershipId);
    if (!store) throw new AppError("Dealership not found", 404);
    return store.id;
  }
  if (dealership === null || dealership === "" || dealership === "Unassigned") {
    return null;
  }
  if (dealership) {
    const store = await Dealership.findByName(String(dealership).trim());
    if (!store) throw new AppError("Dealership not found", 404);
    return store.id;
  }
  return undefined;
}

function validateUserPayload(body, { requirePassword = false } = {}) {
  if (!body.name || String(body.name).trim() === "") {
    throw new AppError("Name is required", 400);
  }
  if (!body.email || String(body.email).trim() === "") {
    throw new AppError("Email is required", 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email).trim())) {
    throw new AppError("A valid email is required", 400);
  }
  if (!body.role || !ROLES.includes(body.role)) {
    throw new AppError(`role must be one of: ${ROLES.join(", ")}`, 400);
  }
  if (body.status && !STATUSES.includes(body.status)) {
    throw new AppError("status must be Active, Inactive, or Suspended", 400);
  }
  if (requirePassword) {
    if (!body.password || String(body.password).trim() === "") {
      throw new AppError("Password is required", 400);
    }
    if (String(body.password).length < 8) {
      throw new AppError("Password must be at least 8 characters", 400);
    }
  } else if (body.password && String(body.password).length < 8) {
    throw new AppError("Password must be at least 8 characters", 400);
  }
}

function getRoleOptions() {
  return {
    roles: ROLES,
    statuses: STATUSES,
  };
}

async function listUsers(query) {
  if (query.role && query.role !== "ALL" && !ROLES.includes(query.role)) {
    throw new AppError(`role must be one of: ${ROLES.join(", ")}`, 400);
  }

  const result = await User.list({
    search: query.search || "",
    role: query.role && query.role !== "ALL" ? query.role : "",
    status: query.status || "",
    page: query.page,
    limit: query.limit,
  });
  return {
    users: result.users.map(formatUser),
    pagination: result.pagination,
    roles: ROLES,
  };
}

async function getUser(id) {
  const user = await User.findById(id);
  if (!user) throw new AppError("User not found", 404);
  return formatUser(user);
}

function dealershipNameFromBody(body = {}) {
  return String(
    body.dealership || body.dealershipName || body.dealership_name || ""
  ).trim();
}

async function resolveRegisterDealership({ role, dealershipId, dealershipName }) {
  if (role === "Super Admin") return null;

  if (dealershipId) {
    const store = await Dealership.findById(String(dealershipId).trim());
    if (!store) throw new AppError("Dealership not found", 404);
    return store.id;
  }

  if (!dealershipName) {
    if (role === "Salesperson") {
      throw new AppError("Select a dealership", 400);
    }
    return null;
  }

  const existing = await Dealership.findByName(dealershipName);
  if (existing) return existing.id;

  // Salesperson joins an existing rooftop. Other roles may register a new store name.
  if (role === "Salesperson") {
    throw new AppError("Dealership not found", 404);
  }

  const created = await Dealership.create({
    name: dealershipName,
    status: "Active",
  });
  return created.id;
}

/**
 * Public self-register (no login token).
 */
async function registerUser(body = {}) {
  const role = String(body.role || "").trim();
  if (!role || !ROLES.includes(role) || role === "Super Admin") {
    throw new AppError("This role cannot register", 400);
  }

  const dealershipId = await resolveRegisterDealership({
    role,
    dealershipId: body.dealershipId || null,
    dealershipName: dealershipNameFromBody(body),
  });

  const user = await createUser({
    name: body.name,
    email: body.email,
    password: body.password,
    role,
    dealershipId,
    phone: body.phone || null,
    status: "Active",
  });

  return {
    user,
    message: "Account created. Sign in with your email and password.",
  };
}

async function createUser(body) {
  validateUserPayload(body, { requirePassword: true });

  const normalizedEmail = String(body.email).trim().toLowerCase();
  const existing = await User.findByEmail(normalizedEmail);
  if (existing) {
    throw new AppError("Email already registered", 409);
  }

  let dealershipId = await resolveDealershipId(body.dealershipId, body.dealership);
  if (dealershipId === undefined) {
    dealershipId = null;
  }
  if (body.role === "Super Admin") {
    dealershipId = null;
  }

  const salespersonId =
    body.role === "Salesperson"
      ? body.salespersonId || `sp_${randomUUID().slice(0, 6)}`
      : null;

  const hashedPassword = await bcrypt.hash(String(body.password), 10);

  let user = await User.create({
    name: String(body.name).trim(),
    email: normalizedEmail,
    password: hashedPassword,
    role: body.role,
    dealershipId,
    phone: body.phone || null,
    status: body.status || "Active",
    salespersonId,
    isActive: body.isActive === undefined ? true : Boolean(body.isActive),
  });

  // Step 2: new salesperson automatically gets the next never-reused REP_XX.
  if (user.role === "Salesperson" && user.dealershipId) {
    user = await ensureSalespersonRepCode(user);
  }

  return formatUser(user);
}

async function updateUser(id, body) {
  const current = await User.findById(id);
  if (!current) throw new AppError("User not found", 404);

  validateUserPayload({
    name: body.name !== undefined ? body.name : current.name,
    email: body.email !== undefined ? body.email : current.email,
    role: body.role !== undefined ? body.role : current.role,
    status: body.status !== undefined ? body.status : current.status,
    password: body.password,
  });

  const normalizedEmail =
    body.email !== undefined
      ? String(body.email).trim().toLowerCase()
      : current.email;

  if (normalizedEmail !== current.email) {
    const existing = await User.findByEmail(normalizedEmail);
    if (existing && existing.id !== id) {
      throw new AppError("Email already registered", 409);
    }
  }

  const role = body.role !== undefined ? body.role : current.role;
  let dealershipId = current.dealershipId;

  if (body.dealershipId !== undefined || body.dealership !== undefined) {
    const resolved = await resolveDealershipId(body.dealershipId, body.dealership);
    dealershipId = resolved === undefined ? null : resolved;
  }
  if (role === "Super Admin") {
    dealershipId = null;
  }

  const salespersonId =
    role === "Salesperson"
      ? body.salespersonId !== undefined
        ? body.salespersonId
        : current.salespersonId || `sp_${randomUUID().slice(0, 6)}`
      : null;

  if (body.password) {
    const hashedPassword = await bcrypt.hash(body.password, 10);
    await User.updatePassword(id, hashedPassword);
  }

  let user = await User.update(id, {
    name: body.name !== undefined ? String(body.name).trim() : current.name,
    email: normalizedEmail,
    role,
    dealershipId,
    phone: body.phone !== undefined ? body.phone : current.phone,
    status: body.status !== undefined ? body.status : current.status,
    salespersonId,
    repCode: current.repCode || null,
    isActive:
      body.isActive !== undefined
        ? Boolean(body.isActive)
        : current.isActive !== false,
  });

  // Promoting to Salesperson (or still salesperson without a code) → assign REP_XX once.
  if (user.role === "Salesperson" && user.dealershipId && !user.repCode) {
    await assignRepCodeToUser(user.id, user.dealershipId);
    user = await User.findById(user.id);
  }

  return formatUser(user);
}

async function deleteUser(id, currentUserId) {
  const user = await User.findById(id);
  if (!user) throw new AppError("User not found", 404);
  if (currentUserId && currentUserId === id) {
    throw new AppError("You cannot delete your own account", 400);
  }
  await User.remove(id);
  return { id };
}

module.exports = {
  listUsers,
  getUser,
  createUser,
  registerUser,
  updateUser,
  deleteUser,
  formatUser,
  getRoleOptions,
};
