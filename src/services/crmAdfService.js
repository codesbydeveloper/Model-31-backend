const { sendTextEmail } = require("./postmarkService");

function xmlEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function splitName(fullName) {
  const parts = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return { first: "Customer", last: "" };
  if (parts.length === 1) return { first: parts[0], last: "" };
  return { first: parts[0], last: parts.slice(1).join(" ") };
}

function buildAdfXml({
  dealerName,
  lead,
  event,
  dealSheet = "",
  vehicleOverride = "",
}) {
  const name = splitName(lead?.customerName);
  const vehicle = String(vehicleOverride || lead?.vehicle || "").trim();
  const providerSource = String(lead?.providerSource || "").trim();
  const providerLeadId = String(lead?.providerLeadId || "").trim();
  const includeProvider = Boolean(providerSource && providerLeadId);
  const now = new Date().toISOString();
  const notes = [
    `Model 31 ${event}`,
    dealSheet ? `Deal Sheet:\n${dealSheet}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const idLine = includeProvider
    ? `    <id sequence="1" source="${xmlEscape(providerSource)}">${xmlEscape(providerLeadId)}</id>\n`
    : "";

  return (
    `<?xml version="1.0"?>\n` +
    `<?adf version="1.0"?>\n` +
    `<adf>\n` +
    `  <prospect status="new">\n` +
    idLine +
    `    <requestdate>${xmlEscape(now)}</requestdate>\n` +
    `    <vehicle interest="buy" status="used">\n` +
    `      <year></year>\n` +
    `      <make></make>\n` +
    `      <model>${xmlEscape(vehicle)}</model>\n` +
    `    </vehicle>\n` +
    `    <customer>\n` +
    `      <contact>\n` +
    `        <name part="first">${xmlEscape(name.first)}</name>\n` +
    `        <name part="last">${xmlEscape(name.last)}</name>\n` +
    `        <email>${xmlEscape(lead?.customerEmail || "")}</email>\n` +
    `        <phone type="voice">${xmlEscape(lead?.customerPhone || "")}</phone>\n` +
    `      </contact>\n` +
    `      <comments>${xmlEscape(notes)}</comments>\n` +
    `    </customer>\n` +
    `    <vendor>\n` +
    `      <vendorname>${xmlEscape(dealerName || "Dealership")}</vendorname>\n` +
    `    </vendor>\n` +
    (includeProvider
      ? `    <provider>\n` +
        `      <name part="full">${xmlEscape(providerSource)}</name>\n` +
        `      <service>${xmlEscape(providerSource)}</service>\n` +
        `    </provider>\n`
      : "") +
    `  </prospect>\n` +
    `</adf>\n`
  );
}

async function pushCrmAdfHandoff({
  dealer,
  lead,
  event,
  dealSheet = "",
  vehicle = "",
}) {
  const to = String(dealer?.crm_adf_email || dealer?.crmAdfEmail || "").trim();
  if (!to) return { sent: false, skipped: true, reason: "no_crm_adf_email" };
  if (!lead) return { sent: false, skipped: true, reason: "no_lead" };

  const xml = buildAdfXml({
    dealerName: dealer.name || dealer.dealershipName || "",
    lead,
    event,
    dealSheet,
    vehicleOverride: vehicle,
  });

  const sent = await sendTextEmail({
    to,
    subject: `Model 31 CRM handoff: ${event}`,
    text: xml,
    from: String(dealer.inbound_email || "").trim() || undefined,
  });
  return { ...sent, skipped: Boolean(sent.skipped), event };
}

module.exports = { buildAdfXml, pushCrmAdfHandoff };
