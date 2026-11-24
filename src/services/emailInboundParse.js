const { headerKey, rowsToObjects, cell } = require("./bdcLeadManagerService");

function extractEmails(value) {
  const found = String(value || "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  return [...new Set(found.map((item) => item.toLowerCase()))];
}

function htmlToText(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function looksLikeBase64(value) {
  const text = String(value || "").replace(/\s/g, "");
  if (text.length < 16 || text.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text);
}

function attachmentText(item) {
  const raw = String(item.Content || item.content || "");
  const encoding = String(item.ContentTransferEncoding || item.encoding || "").toLowerCase();
  const postmarkContent = item.Content != null && encoding !== "utf8" && encoding !== "text";
  if (encoding === "base64" || (postmarkContent && looksLikeBase64(raw))) {
    const decoded = Buffer.from(raw.replace(/\s/g, ""), "base64").toString("utf8");
    if (decoded && !decoded.includes("\uFFFD")) return decoded;
  }
  return raw;
}

function attachmentName(item) {
  return String(item.Name || item.name || item.filename || "file").trim();
}

function attachmentType(item) {
  return String(item.ContentType || item.contentType || item.type || "").toLowerCase();
}

function normalizeInbound(body) {
  const src = body && typeof body === "object" ? body : {};
  let attachments = src.Attachments || src.attachments || [];
  if (typeof attachments === "string") {
    try {
      attachments = JSON.parse(attachments);
    } catch {
      attachments = [];
    }
  }
  if (!Array.isArray(attachments)) attachments = [];
  const text = String(src.TextBody || src.StrippedTextReply || src.text || src.Text || "").trim();
  const html = String(src.HtmlBody || src.html || "");
  return {
    from: String(src.From || src.from || src.FromFull?.Email || ""),
    to: [src.To, src.to, src.OriginalRecipient, src.Cc, src.cc, src.Bcc]
      .filter(Boolean)
      .join(" "),
    subject: String(src.Subject || src.subject || "").trim(),
    text: text || htmlToText(html),
    messageId: String(src.MessageID || src.MessageId || src.messageId || "").trim(),
    attachments: attachments.map((item) => ({
      name: attachmentName(item),
      type: attachmentType(item),
      text: attachmentText(item),
    })),
  };
}

function isCsvAttachment(file) {
  const name = file.name.toLowerCase();
  return name.endsWith(".csv") || file.type.includes("csv") || file.type.includes("comma-separated");
}

function isXmlAttachment(file) {
  const name = file.name.toLowerCase();
  return name.endsWith(".xml") || file.type.includes("xml");
}

function isXmlText(text) {
  const sample = String(text || "").trim().slice(0, 400).toLowerCase();
  return sample.startsWith("<?xml") || sample.startsWith("<adf") || sample.includes("<prospect");
}

function csvKind(rows) {
  const headers = new Set();
  rows.forEach((row) => Object.keys(row).forEach((key) => headers.add(key)));
  const has = (name) => headers.has(headerKey(name));
  const service = has("service_date");
  const vin = has("vin");
  const phone = has("phone") || has("customer_phone");
  if ((service && (vin || phone)) || (vin && phone)) return "mixed";
  if (service) return "service";
  if (vin) return "inventory";
  if (phone) return "leads";
  return "unknown";
}

function rowBucket(kind, row) {
  if (kind === "inventory") return "inventory";
  if (kind === "leads") return "leads";
  if (kind === "service") return "service";
  if (cell(row, "service_date")) return "service";
  if (cell(row, "vin")) return "inventory";
  if (cell(row, "phone", "customer_phone")) return "leads";
  return "skip";
}

function keepServiceRow(row, now = new Date()) {
  const year = Number(cell(row, "year", "vehicle_year"));
  const mileage = Number(String(cell(row, "mileage", "miles")).replace(/[^0-9]/g, ""));
  const age = Number.isFinite(year) && year > 1900 ? now.getFullYear() - year : null;
  const ageOk = age != null && age >= 2 && age <= 6;
  const milesOk = Number.isFinite(mileage) && mileage >= 60000;
  return ageOk || milesOk;
}

function sqlDate(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) {
    return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  }
  return null;
}

function tagText(block, tag) {
  const match = String(block || "").match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  if (!match) return "";
  return match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function namePart(block, part) {
  const match = String(block || "").match(
    new RegExp(`<name[^>]*part=["']${part}["'][^>]*>([\\s\\S]*?)</name>`, "i")
  );
  return match ? match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";
}

function parseXmlLead(xml) {
  const source = String(xml || "");
  const customer = source.match(/<customer[\s\S]*?<\/customer>/i);
  const block = customer ? customer[0] : source;
  const vehicles = source.match(/<vehicle[\s\S]*?<\/vehicle>/gi) || [];
  const interest =
    vehicles.find((item) => /interest/i.test(item) && !/trade-in/i.test(item)) || vehicles[0] || "";
  const first = namePart(block, "first");
  const last = namePart(block, "last");
  const full = namePart(block, "full") || tagText(block, "fullname");
  const name = full || [first, last].filter(Boolean).join(" ").trim();
  const phone = tagText(block, "phone");
  const email = tagText(block, "email");
  const year = tagText(interest, "year");
  const make = tagText(interest, "make");
  const model = tagText(interest, "model");
  const vehicle = [year, make, model].filter(Boolean).join(" ").trim() || tagText(interest, "model");
  return { name, phone, email, vehicle };
}

function sourceLabel(mail) {
  const blob = `${mail.subject || ""} ${mail.from || ""}`.toLowerCase();
  if (blob.includes("cargurus")) return "CarGurus";
  if (blob.includes("autotrader")) return "Autotrader";
  if (blob.includes("craigslist")) return "Craigslist";
  if (blob.includes("facebook")) return "Facebook";
  if (blob.includes("website") || blob.includes("contact form")) return "Website";
  return "Email";
}

module.exports = {
  extractEmails,
  htmlToText,
  normalizeInbound,
  isCsvAttachment,
  isXmlAttachment,
  isXmlText,
  csvKind,
  rowBucket,
  keepServiceRow,
  sqlDate,
  parseXmlLead,
  sourceLabel,
  rowsToObjects,
  cell,
};
