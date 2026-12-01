const { randomUUID } = require("crypto");
const pool = require("../config/database");
const Lead = require("../models/Lead");
const Conversation = require("../models/Conversation");
const MerchandisingVehicle = require("../models/MerchandisingVehicle");
const { normalizePhone } = require("../utils/smsPhone");
const { sendTextEmail } = require("./postmarkService");
const { noticeKind, emailManager } = require("./emailManagerService");
const {
  verifyTimingSafeSecret,
  verifyBasicAuth,
  enforceDealerRateLimit,
  inspectUntrustedText,
} = require("./securityFoundation");
const { processSecureInventoryCsv } = require("./inventorySecurityIngest");
const { isAiPaused, writeAudit } = require("./aiAuthorizationService");
const {
  extractEmails,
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
} = require("./emailInboundParse");

function result(action, extra = {}) {
  return { status: 200, body: { success: true, action, ...extra } };
}

async function findDealer(addresses) {
  const unique = [...new Set(addresses.map((item) => String(item || "").toLowerCase()).filter(Boolean))];
  if (!unique.length) return null;
  const [rows] = await pool.query(
    `SELECT id, name, plan_type, email_ai_enabled, inbound_email, timezone,
            sms_manager_email, sms_status, sms_phone_number
     FROM dealerships
     WHERE email_ai_enabled = 1
       AND inbound_email IN (${unique.map(() => "?").join(", ")})
     LIMIT 1`,
    unique
  );
  return rows[0] || null;
}

async function claimMessage(messageId, dealershipId, kind) {
  if (!messageId) return true;
  const id = `ein_${randomUUID().slice(0, 8)}`;
  try {
    await pool.query(
      `INSERT INTO email_inbound_log (id, dealership_id, message_id, kind) VALUES (?, ?, ?, ?)`,
      [id, dealershipId, messageId.slice(0, 191), kind]
    );
    return true;
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return false;
    throw err;
  }
}

async function releaseMessage(messageId) {
  if (!messageId) return;
  await pool.query(`DELETE FROM email_inbound_log WHERE message_id = ?`, [messageId.slice(0, 191)]);
}

async function findRecentLead(dealershipId, phone, email) {
  if (!phone && !email) return null;
  const [rows] = await pool.query(
    `SELECT id FROM leads
     WHERE dealership_id = ?
       AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 14 DAY)
       AND (
         (? <> '' AND customer_phone = ?)
         OR (? <> '' AND customer_email IS NOT NULL AND LOWER(customer_email) = LOWER(?))
       )
     ORDER BY created_at DESC
     LIMIT 1`,
    [dealershipId, phone || "", phone || "", email || "", email || ""]
  );
  return rows[0] || null;
}

async function saveLead(dealer, fields, source) {
  const phone = normalizePhone(fields.phone);
  const email = String(fields.email || "").trim().toLowerCase();
  const name = String(fields.name || "").trim() || email || phone || "Email lead";
  const recent = await findRecentLead(dealer.id, phone, email);
  if (recent) return { lead: null, dropped: true, leadId: recent.id };
  const lead = await Lead.create({
    customerName: name.slice(0, 191),
    customerPhone: phone || null,
    customerEmail: email || null,
    vehicle: fields.vehicle || null,
    dealershipId: dealer.id,
    source,
    pipeline: "DEALERSHIP",
    status: "NEW",
    score: 50,
    tier: "Tier C",
    notes: fields.notes || null,
  });
  return { lead, dropped: false, leadId: lead.id };
}

async function addThread(leadId, senderType, message) {
  const text = String(message || "").trim();
  if (!leadId || !text) return;
  await Conversation.createMessage({ leadId, senderType, message: text.slice(0, 5000) });
}

async function saveVehicle(dealer, row) {
  const vin = cell(row, "vin").toUpperCase();
  if (!vin) return false;
  const year = Number(cell(row, "year")) || null;
  const make = cell(row, "make");
  const model = cell(row, "model");
  const trim = cell(row, "trim");
  const color = cell(row, "color");
  const price = Number(String(cell(row, "price")).replace(/[^0-9.]/g, "")) || 0;
  const mileageRaw = cell(row, "mileage", "miles");
  const mileage = mileageRaw ? Number(String(mileageRaw).replace(/[^0-9]/g, "")) : null;
  const stockNumber = cell(row, "stock_number", "stock");
  const vehicle = [year, make, model, trim].filter(Boolean).join(" ") || vin;
  const existing = await MerchandisingVehicle.findById(vin, dealer.id);
  const payload = {
    dealershipId: dealer.id,
    stockNumber: stockNumber || existing?.stockNumber || undefined,
    vin,
    year: year || existing?.year || null,
    make: make || existing?.make || null,
    model: model || existing?.model || null,
    trim: trim || existing?.trim || null,
    color: color || existing?.color || null,
    mileage: Number.isFinite(mileage) ? mileage : existing?.mileage ?? null,
    vehicle,
    price: price > 0 ? price : existing?.price || 0,
    status: existing?.status || "LIVE",
  };
  if (existing && existing.dealershipId === dealer.id) {
    await MerchandisingVehicle.update(existing.id, payload);
  } else {
    await MerchandisingVehicle.create(payload);
  }
  return true;
}

async function saveServiceContact(dealer, row) {
  if (!keepServiceRow(row)) return false;
  const phone = normalizePhone(cell(row, "phone", "customer_phone"));
  const email = cell(row, "email", "customer_email").toLowerCase();
  if (!phone && !email) return false;
  const serviceDate = sqlDate(cell(row, "service_date"));
  const [existing] = await pool.query(
    `SELECT id FROM email_service_contacts
     WHERE dealership_id = ?
       AND ((? <> '' AND phone = ?) OR (? <> '' AND email = ?))
       AND ((service_date IS NULL AND ? IS NULL) OR service_date = ?)
     LIMIT 1`,
    [dealer.id, phone, phone, email, email, serviceDate, serviceDate]
  );
  if (existing.length) return false;
  const year = cell(row, "year", "vehicle_year");
  const make = cell(row, "make");
  const model = cell(row, "model");
  const vehicle = [year, make, model].filter(Boolean).join(" ") || cell(row, "vehicle");
  const mileageRaw = cell(row, "mileage", "miles");
  const mileage = mileageRaw ? Number(String(mileageRaw).replace(/[^0-9]/g, "")) : null;
  await pool.query(
    `INSERT INTO email_service_contacts
      (id, dealership_id, customer_name, phone, email, vehicle, mileage, service_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      `svc_${randomUUID().slice(0, 8)}`,
      dealer.id,
      cell(row, "name", "customer_name").slice(0, 191) || null,
      phone || null,
      email || null,
      vehicle || null,
      Number.isFinite(mileage) ? mileage : null,
      serviceDate,
    ]
  );
  return true;
}

async function saveCsvLead(dealer, row) {
  const phone = normalizePhone(cell(row, "phone", "customer_phone"));
  if (!phone) return "skipped";
  const name = cell(row, "name", "customer_name") || "Unsold lead";
  const email = cell(row, "email", "customer_email");
  const vehicle = cell(row, "vehicle_interest", "vehicle", "model");
  const match = await Lead.findByPhone(dealer.id, phone);
  if (match) {
    await Lead.update(match.id, {
      ...match,
      customerName: name,
      customerPhone: phone,
      customerEmail: email || match.customerEmail,
      vehicle: vehicle || match.vehicle,
      source: match.source || "CSV",
    });
    return "updated";
  }
  await Lead.create({
    customerName: name.slice(0, 191),
    customerPhone: phone,
    customerEmail: email || null,
    vehicle: vehicle || null,
    dealershipId: dealer.id,
    source: "CSV",
    pipeline: "DEALERSHIP",
    status: "NEW",
    score: 50,
    tier: "Tier C",
  });
  return "created";
}

async function processCsv(dealer, files) {
  const counts = {
    cars: 0,
    leadsCreated: 0,
    leadsUpdated: 0,
    service: 0,
    skipped: 0,
    quarantined: 0,
    duplicateFiles: 0,
    batches: [],
  };
  for (const file of files) {
    const rows = rowsToObjects(file.text);
    const kind = csvKind(rows);
    if (!rows.length || kind === "unknown") {
      counts.skipped += 1;
      continue;
    }

    if (kind === "inventory" || kind === "mixed") {
      const secure = await processSecureInventoryCsv({
        dealershipId: dealer.id,
        sourceName: file.name || "inventory.csv",
        fileBuffer: Buffer.from(file.text, "utf8"),
        actor: "email_webhook",
      });
      if (secure.action === "duplicate_file") {
        counts.duplicateFiles += 1;
      } else {
        counts.cars += Number(secure.accepted) || 0;
        counts.quarantined += Number(secure.quarantined) || 0;
        counts.batches.push(secure.batchId);
      }
      if (kind === "inventory") continue;
    }

    for (const row of rows) {
      const bucket = rowBucket(kind, row);
      if (bucket === "inventory") continue;
      if (bucket === "leads") {
        const outcome = await saveCsvLead(dealer, row);
        if (outcome === "created") counts.leadsCreated += 1;
        else if (outcome === "updated") counts.leadsUpdated += 1;
        else counts.skipped += 1;
      } else if (bucket === "service") {
        if (await saveServiceContact(dealer, row)) counts.service += 1;
        else counts.skipped += 1;
      } else {
        counts.skipped += 1;
      }
    }
  }
  await pool.query(`UPDATE dealerships SET last_synced_at = UTC_TIMESTAMP() WHERE id = ?`, [dealer.id]);
  return counts;
}

async function askModel(system, user) {
  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return null;
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user.slice(0, 12000) },
      ],
    }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("[EMAIL] OpenAI failed:", data?.error?.message || response.status);
    return null;
  }
  try {
    return JSON.parse(data?.choices?.[0]?.message?.content || "{}");
  } catch {
    return null;
  }
}

async function inventoryLines(dealershipId) {
  const [rows] = await pool.query(
    `SELECT year, make, model, trim, price
     FROM merchandising_vehicles
     WHERE dealership_id = ? AND status = 'LIVE'
     ORDER BY updated_at DESC
     LIMIT 40`,
    [dealershipId]
  );
  if (!rows.length) return "No cars are listed.";
  return rows
    .map((row) => {
      const name = [row.year, row.make, row.model, row.trim].filter(Boolean).join(" ");
      const price = Number(row.price);
      const money = price > 0 ? ` — $${price.toLocaleString("en-US")}` : "";
      return `${name}${money}`;
    })
    .join("\n");
}

async function processXml(dealer, mail, xml) {
  const parsed = parseXmlLead(xml);
  const saved = await saveLead(dealer, parsed, sourceLabel(mail));
  if (saved.dropped) return result("duplicate", { leadId: saved.leadId });
  await addThread(saved.leadId, "CUSTOMER", mail.text || `${parsed.name} asked about ${parsed.vehicle || "a car"}.`);
  const kind = noticeKind(mail);
  const mailed = await emailManager(dealer, kind, { ...parsed, source: sourceLabel(mail) });
  return result("xml_lead", { leadId: saved.leadId, source: sourceLabel(mail), managerEmailSent: Boolean(mailed.sent) });
}

async function processPlain(dealer, mail) {
  const fromEmail = extractEmails(mail.from)[0] || "";
  const extracted = await askModel(
    'Extract a car-dealership email. Return JSON: {"kind":"spam|lead|question","name":"","phone":"","email":"","vehicle":"","appointment":"","dealSheet":false}. ' +
      "kind spam means a newsletter, ad, or anything that is not a real buyer. " +
      "kind question means they ask about price or whether a car is available. " +
      "kind lead means they want to buy or left contact about a car. " +
      "appointment is the time they asked to come in, or empty. dealSheet is true only when the email is a deal sheet. " +
      "Do not invent a phone or email.",
    `From: ${mail.from}\nSubject: ${mail.subject}\n\n${mail.text}`
  );
  const kind = String(extracted?.kind || "").toLowerCase();
  if (kind === "spam") return result("spam");
  const fields = {
    name: extracted?.name || "",
    phone: extracted?.phone || "",
    email: extracted?.email || fromEmail,
    vehicle: extracted?.vehicle || "",
    appointment: extracted?.appointment || "",
    dealSheet: Boolean(extracted?.dealSheet),
    notes: mail.subject || null,
  };
  if (!extracted) {
    const phone = mail.text.match(/\+?\d[\d\s().-]{8,}\d/);
    fields.phone = phone ? phone[0] : "";
    fields.vehicle = mail.subject || "";
  }
  if (!normalizePhone(fields.phone) && !fields.email) return result("needs_ai");
  if (kind === "question" || (!kind && String(mail.text || "").includes("?"))) {
    return answerQuestion(dealer, mail, fields);
  }
  const saved = await saveLead(dealer, fields, sourceLabel(mail));
  if (saved.dropped) return result("duplicate", { leadId: saved.leadId });
  await addThread(saved.leadId, "CUSTOMER", mail.text || mail.subject);
  const notice = noticeKind(mail, extracted);
  const mailed = await emailManager(dealer, notice, { ...fields, source: sourceLabel(mail) });
  return result("ai_lead", {
    leadId: saved.leadId,
    source: sourceLabel(mail),
    managerEmailSent: Boolean(mailed.sent),
  });
}

async function answerQuestion(dealer, mail, fields) {
  const fromEmail = extractEmails(mail.from)[0] || fields.email || "";
  const recent = await findRecentLead(dealer.id, normalizePhone(fields.phone), fromEmail);
  let leadId = recent?.id || null;
  let created = false;
  if (!leadId) {
    const saved = await saveLead(dealer, { ...fields, email: fromEmail }, sourceLabel(mail));
    leadId = saved.leadId;
    created = !saved.dropped;
  }
  const kind = noticeKind(mail, fields);
  if (created || kind !== "lead") {
    await emailManager(dealer, kind, { ...fields, email: fromEmail, source: sourceLabel(mail) });
  }
  await addThread(leadId, "CUSTOMER", mail.text || mail.subject);
  const cars = await inventoryLines(dealer.id);
  const reply = await askModel(
    "You reply to a car shopper by email for one dealership. Return JSON {\"reply\":\"\"}. " +
      "Use only the inventory list. If the car is not listed, say it is not on the list. " +
      "Do not invent a price. Keep it under 80 words. Plain text.",
    `Dealership: ${dealer.name}\nInventory:\n${cars}\n\nCustomer:\n${mail.text}`
  );
  const text = String(reply?.reply || "").trim();
  if (!text) return result("question_saved", { leadId, replySent: false });
  await addThread(leadId, "AI", text);
  const replyFrom = String(dealer.inbound_email || "").trim();
  if (!replyFrom) {
    console.log("[EMAIL] Dealer inbound email is missing; skip AI reply send.");
    return result("ai_reply", { leadId, replySent: false, reason: "missing_dealer_from" });
  }
  const sent = await sendTextEmail({
    to: fromEmail,
    from: replyFrom,
    subject: mail.subject ? `Re: ${mail.subject}` : `${dealer.name} inventory`,
    text,
  });
  return result("ai_reply", {
    leadId,
    replySent: Boolean(sent.sent),
    from: replyFrom,
  });
}

async function handleEmailWebhook(req) {
  const secret = String(process.env.EMAIL_WEBHOOK_SECRET || process.env.POSTMARK_WEBHOOK_PASS || "").trim();
  const basicUser = String(process.env.POSTMARK_WEBHOOK_USER || "").trim();
  const basicPass = String(process.env.POSTMARK_WEBHOOK_PASS || "").trim();
  const headerSecret = String(req.get("x-email-webhook-secret") || req.get("x-webhook-secret") || "");
  const basicOk = basicUser || basicPass ? verifyBasicAuth(req.get("authorization"), basicUser, basicPass) : false;
  const headerOk = secret ? verifyTimingSafeSecret(headerSecret, secret) : false;
  if ((basicUser || basicPass || secret) && !(basicOk || headerOk)) {
    return { status: 401, body: { success: false, message: "UNAUTHORIZED_WEBHOOK" } };
  }

  const mail = normalizeInbound(req.body);
  const dealer = await findDealer(extractEmails(mail.to));
  if (!dealer) return result("ignored", { reason: "No dealership for that address" });

  const allowed = await enforceDealerRateLimit(dealer.id, "email_ingest", 60, 3600);
  if (!allowed) {
    return { status: 429, body: { success: false, message: "RATE_LIMIT_EXCEEDED" } };
  }

  const csvFiles = mail.attachments.filter((file) => isCsvAttachment(file) || csvKind(rowsToObjects(file.text)) !== "unknown");
  const xmlFile = mail.attachments.find((file) => isXmlAttachment(file) || isXmlText(file.text));
  const kind = csvFiles.length ? "csv" : xmlFile || isXmlText(mail.text) ? "xml" : "email";
  const claimed = await claimMessage(mail.messageId, dealer.id, kind);
  if (!claimed) return result("already_processed");

  try {
    if (csvFiles.length) {
      const counts = await processCsv(dealer, csvFiles);
      return result("csv", counts);
    }
    if (xmlFile || isXmlText(mail.text)) {
      return await processXml(dealer, mail, xmlFile ? xmlFile.text : mail.text);
    }
    const inspected = inspectUntrustedText(mail.text || mail.subject || "", 4000);
    if (inspected.suspicious) {
      await writeAudit({
        dealershipId: dealer.id,
        action: "PROMPT_INJECTION",
        authorized: false,
        reasonCode: "PROMPT_INJECTION_DETECTED",
        actor: "email_webhook",
        metadata: { subject: mail.subject || "" },
      });
    }
    if ((await isAiPaused()) && String(mail.text || "").includes("?")) {
      return result("ai_paused", { message: "AI automation is paused" });
    }
    return await processPlain(dealer, { ...mail, text: inspected.text || mail.text });
  } catch (err) {
    await releaseMessage(mail.messageId);
    throw err;
  }
}

module.exports = { handleEmailWebhook };
