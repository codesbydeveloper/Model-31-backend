const AppError = require("../utils/AppError");
const { getBillboardKit, getRepLinkKit } = require("../services/socialBillboardService");
const { generateStampedPost } = require("../services/stampedPostService");
const { success } = require("../utils/response");

const KIT_ROLES = [
  "Dealership Admin",
  "Dealership Manager",
  "Marketing Manager",
  "Super Admin",
  "Salesperson",
];

function resolveDealerId(req) {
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
  return dealerId;
}

async function billboardKit(req, res, next) {
  try {
    const dealerId = resolveDealerId(req);
    const query = { ...(req.query || {}) };
    // Salespeople may only use their own REP code for car posts.
    if (req.user?.role === "Salesperson") {
      const { ensureSalespersonRepCode } = require("../services/billboardRepCodeService");
      const me = await ensureSalespersonRepCode(req.user);
      const myCode = String(me.repCode || "").trim();
      if (!myCode) {
        throw new AppError("No Billboard code assigned to this salesperson", 400);
      }
      query.repCode = myCode;
    }
    const kit = await getBillboardKit(dealerId, query);
    return success(res, { billboardKit: kit, ...kit });
  } catch (err) {
    next(err);
  }
}

async function billboardLinks(req, res, next) {
  try {
    const dealerId = resolveDealerId(req);
    const links = await getRepLinkKit(dealerId);
    return success(res, links);
  } catch (err) {
    next(err);
  }
}

/** Step 5–7: public PNG for Share Square / Story (browser-openable). */
async function stampedPost(req, res, next) {
  try {
    const dealerId = String(req.params.dealerId || "").trim();
    const stock = String(req.params.stock || "").trim();
    const result = await generateStampedPost(dealerId, stock, req.query || {});
    res.set("Content-Type", result.contentType);
    res.set("Cache-Control", "public, max-age=3600");
    return res.status(200).send(result.png);
  } catch (err) {
    next(err);
  }
}

module.exports = { billboardKit, billboardLinks, stampedPost };
