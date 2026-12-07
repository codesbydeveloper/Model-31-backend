const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { error } = require("../utils/response");

async function authMiddleware(req, res, next) {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      return error(res, "Authentication required", 401);
    }

    const token = header.slice(7).trim();
    if (!token) {
      return error(res, "Authentication required", 401);
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return error(res, "Invalid or expired token", 401);
    }

    const user = await User.findById(decoded.id);
    if (!user) {
      return error(res, "Invalid or expired token", 401);
    }

    // Screen 4 View Rooftop: Super Admin short-lived token with viewRooftopId.
    const viewRooftopId = String(decoded.viewRooftopId || "").trim();
    if (user.role === "Super Admin" && viewRooftopId) {
      req.viewRooftopId = viewRooftopId;
      req.user = {
        ...user,
        dealershipId: viewRooftopId,
        viewingRooftop: true,
      };
    } else {
      req.user = user;
    }
    next();
  } catch (err) {
    next(err);
  }
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== "Super Admin") {
    return error(res, "Super Admin access required", 403);
  }
  next();
}

function attachDealershipId(req, res) {
  // Super Admin View Rooftop token may open dealer Screens 1–3.
  if (req.user?.role === "Super Admin" && req.viewRooftopId) {
    req.dealershipId = req.viewRooftopId;
    return true;
  }
  if (!req.user?.dealershipId) {
    error(res, "No dealership assigned to this account", 403);
    return false;
  }
  req.dealershipId = req.user.dealershipId;
  return true;
}

function requireDealershipPortal(req, res, next) {
  const { DEALERSHIP_PORTAL_ROLES } = require("../utils/constants");
  if (req.user?.role === "Super Admin" && req.viewRooftopId) {
    req.dealershipId = req.viewRooftopId;
    return next();
  }
  if (!req.user || !DEALERSHIP_PORTAL_ROLES.includes(req.user.role)) {
    return error(res, "Dealership access required", 403);
  }
  if (!attachDealershipId(req, res)) return;
  next();
}

/**
 * Read-only dealership screens (Settings / CSV Hub / Verified Sold):
 * Admin + Manager can edit elsewhere; Salesperson may VIEW only.
 */
function requireDealershipRead(req, res, next) {
  const { DEALERSHIP_PORTAL_ROLES } = require("../utils/constants");
  const role = req.user?.role;
  const allowed =
    role === "Salesperson" ||
    DEALERSHIP_PORTAL_ROLES.includes(role) ||
    (role === "Super Admin" && req.viewRooftopId);
  if (!req.user || !allowed) {
    return error(res, "Dealership access required", 403);
  }
  if (!attachDealershipId(req, res)) return;
  next();
}

function requireBdcManager(req, res, next) {
  if (!req.user || req.user.role !== "BDC Manager") {
    return error(res, "BDC Manager access required", 403);
  }
  next();
}

function requireSalesperson(req, res, next) {
  if (!req.user || req.user.role !== "Salesperson") {
    return error(res, "Salesperson access required", 403);
  }
  next();
}

function requireMarketingManager(req, res, next) {
  if (!req.user || req.user.role !== "Marketing Manager") {
    return error(res, "Marketing Manager access required", 403);
  }
  next();
}

function requireServiceAdvisor(req, res, next) {
  if (!req.user || req.user.role !== "Service Advisor") {
    return error(res, "Service Advisor access required", 403);
  }
  if (!req.user.dealershipId) {
    return error(res, "No dealership assigned to this account", 403);
  }
  req.dealershipId = req.user.dealershipId;
  req.advisorId = req.user.id;
  next();
}

function requireServiceManager(req, res, next) {
  if (!req.user || req.user.role !== "Service Manager") {
    return error(res, "Service Manager access required", 403);
  }
  if (!req.user.dealershipId) {
    return error(res, "No dealership assigned to this account", 403);
  }
  req.dealershipId = req.user.dealershipId;
  next();
}

function requireInventoryManager(req, res, next) {
  if (!req.user || req.user.role !== "Inventory Manager") {
    return error(res, "Inventory Manager access required", 403);
  }
  if (!req.user.dealershipId) {
    return error(res, "No dealership assigned to this account", 403);
  }
  req.dealershipId = req.user.dealershipId;
  next();
}

function requireDealershipInventoryRead(req, res, next) {
  const { DEALERSHIP_PORTAL_ROLES } = require("../utils/constants");
  const role = req.user?.role;
  const allowed = role === "Inventory Manager" || DEALERSHIP_PORTAL_ROLES.includes(role);
  if (!req.user || !allowed) {
    return error(res, "Inventory access required", 403);
  }
  if (!req.user.dealershipId) {
    return error(res, "No dealership assigned to this account", 403);
  }
  req.dealershipId = req.user.dealershipId;
  next();
}

module.exports = {
  authMiddleware,
  requireSuperAdmin,
  requireDealershipPortal,
  requireDealershipRead,
  requireBdcManager,
  requireSalesperson,
  requireMarketingManager,
  requireServiceAdvisor,
  requireServiceManager,
  requireInventoryManager,
  requireDealershipInventoryRead,
};
