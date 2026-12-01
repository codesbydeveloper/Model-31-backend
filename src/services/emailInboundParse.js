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

function headerMap(src) {
  const map = {};
  const list = src.Headers || src.headers || [];
  if (Array.isArray(list)) {
    list.forEach((item) => {
      const name = String(item?.Name || item?.name || "").trim().toLowerCase();
      const value = String(item?.Value || item?.value || "").trim();
      if (name) map[name] = value;
    });
  } else if (list && typeof list === "object") {
    Object.entries(list).forEach(([key, value]) => {
      map[String(key).toLowerCase()] = String(value || "").trim();
    });
  }
  return map;
}

function headerValue(headers, ...names) {
  for (const name of names) {
    const value = headers[String(name).toLowerCase()];
    if (value) return value;
  }
  return "";
}

function isAutoReplyMail(mail) {
  const headers = mail?.headers || {};
  const autoSubmitted = String(headerValue(headers, "auto-submitted") || "").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return true;
  if (headerValue(headers, "x-autoreply", "x-autorespond")) return true;
  const suppress = String(headerValue(headers, "x-auto-response-suppress") || "").toLowerCase();
  if (suppress && suppress !== "none") return true;
  const precedence = String(headerValue(headers, "precedence") || "").toLowerCase();
  if (["bulk", "junk", "list", "auto_reply"].includes(precedence)) return true;
  return false;
}

function buyerEmail(mail) {
  const replyTo = extractEmails(mail?.replyTo || "")[0] || "";
  if (replyTo && !/noreply|no-reply|donotreply|do-not-reply/i.test(replyTo)) return replyTo;
  const from = extractEmails(mail?.from || "")[0] || "";
  if (from && !/noreply|no-reply|donotreply|do-not-reply/i.test(from)) return from;
  return replyTo || from || "";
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
  const headers = headerMap(src);
  const replyTo =
    String(src.ReplyTo || src["Reply-To"] || src.replyTo || src.ReplyToFull?.Email || "").trim() ||
    headerValue(headers, "reply-to");
  return {
    from: String(src.From || src.from || src.FromFull?.Email || ""),
    replyTo,
    to: [src.To, src.to, src.OriginalRecipient, src.Cc, src.cc, src.Bcc]
      .filter(Boolean)
      .join(" "),
    subject: String(src.Subject || src.subject || "").trim(),
    text: text || htmlToText(html),
    messageId: String(src.MessageID || src.MessageId || src.messageId || headerValue(headers, "message-id") || "").trim(),
    headers,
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
  const sold = has("sold_date") || has("sale_date") || (has("buyer_phone") && has("buyer_name"));
  const service = has("service_date");
  const vin = has("vin");
  const phone = has("phone") || has("customer_phone");
  if (sold && (has("buyer_phone") || has("buyer_name") || has("sold_date"))) return "sold";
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
  if (kind === "sold") return "sold";
  if (cell(row, "sold_date", "sale_date") || cell(row, "buyer_phone", "buyer_name")) return "sold";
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
  const full = namePart(block, "full") || tagText(block, "name");
  const name = full || [first, last].filter(Boolean).join(" ").trim();
  const phone = tagText(block, "phone");
  const email = tagText(block, "email");
  const year = tagText(interest, "year");
  const make = tagText(interest, "make");
  const model = tagText(interest, "model");
  const vehicle = [year, make, model].filter(Boolean).join(" ").trim() || tagText(interest, "model");

  const providerBlock = source.match(/<provider[\s\S]*?<\/provider>/i);
  const providerName =
    namePart(providerBlock ? providerBlock[0] : "", "full") ||
    tagText(providerBlock ? providerBlock[0] : "", "name") ||
    tagText(providerBlock ? providerBlock[0] : "", "service");
  const idMatch = source.match(/<id[^>]*source=["']([^"']+)["'][^>]*>([\s\S]*?)<\/id>/i);
  const idMatchAlt = source.match(/<id[^>]*>([\s\S]*?)<\/id>/i);
  const providerSource = String(idMatch?.[1] || providerName || "").trim();
  const providerLeadId = String(idMatch?.[2] || idMatchAlt?.[1] || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    name,
    phone,
    email,
    vehicle,
    providerSource: providerSource || "",
    providerLeadId: providerLeadId || "",
  };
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
  isAutoReplyMail,
  buyerEmail,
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
