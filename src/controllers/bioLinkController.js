const { buildBioHandoffPage } = require("../services/socialBillboardService");

async function bioHandoff(req, res) {
  try {
    const dealerId = String(req.params.dealerId || "").trim();
    const repCode = String(req.params.repCode || "").trim();
    const stock = String(req.query.stock || "").trim();

    if (!dealerId || !repCode) {
      return res.status(400).type("html").send("Missing dealership or rep code");
    }

    const page = await buildBioHandoffPage(dealerId, repCode, stock);
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-store");
    return res.status(200).send(page.html);
  } catch (err) {
    const status = Number(err.statusCode || err.status) || 500;
    if (status === 404) {
      return res.status(404).type("html").send("Dealership not found");
    }
    console.error("[BIO] Redirect error:", err.message || err);
    return res.status(500).type("html").send("Redirect error");
  }
}

module.exports = { bioHandoff };
