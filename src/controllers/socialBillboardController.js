const AppError = require("../utils/AppError");
const { getBillboardKit } = require("../services/socialBillboardService");
const { success } = require("../utils/response");

const KIT_ROLES = [
  "Dealership Admin",
  "Dealership Manager",
  "Marketing Manager",
  "Super Admin",
];

async function billboardKit(req, res, next) {
  try {
    if (!req.user || !KIT_ROLES.includes(req.user.role)) {
      throw new AppError("Billboard access required", 403);
    }
    const requested = String(req.params.dealerId || "").trim();
    const own = String(req.user.dealershipId || req.dealershipId || "").trim();
    const dealerId = requested || own;
    if (!dealerId) throw new AppError("No dealership assigned to this account", 403);
    if (
      requested &&
      req.user.role !== "Super Admin" &&
      req.user.role !== "Marketing Manager" &&
      requested !== own
    ) {
      throw new AppError("You can only view your own dealership billboard kit", 403);
    }
    const kit = await getBillboardKit(dealerId, req.query || {});
    return success(res, { billboardKit: kit, ...kit });
  } catch (err) {
    next(err);
  }
}

module.exports = { billboardKit };
