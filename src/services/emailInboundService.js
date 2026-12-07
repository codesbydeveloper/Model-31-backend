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
const { wantsAppointment, bookEmailAppointment } = require("./emailAppointmentService");
const { processServiceCheckIn } = require("./emailServiceCheckInService");
const { markBuyerSold, markVehicleSold, optOutPhone } = require("./smsSoldCommandService");
const { guardAiReply } = require("./model31ComplianceGuard");
const {
  extractEmails,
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
} = require("./emailInboundParse");

function result(action, extra = {}) {
  return { status: 200, body: { success: true, action, ...extra } };
}

async function findDealer(addresses) {
  const unique = [
    ...new Set(
      addresses
        .map((item) =>
          String(item || "")
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, "")
        )
        .filter(Boolean)
    ),
  ];
  if (!unique.length) return null;
  const selectSql = `SELECT id, name, plan_type, email_ai_enabled, inbound_email, service_inbound_email,
            timezone, sms_manager_email, sms_status, sms_phone_number, crm_adf_email
     FROM dealerships`;
  const [rows] = await pool.query(
    `${selectSql}
     WHERE email_ai_enabled = 1
       AND (
         inbound_email IN (${unique.map(() => "?").join(", ")})
         OR service_inbound_email IN (${unique.map(() => "?").join(", ")})
       )
     LIMIT 1`,
    [...unique, ...unique]
  );
  let row = rows[0] || null;
  let inboxKind = "sales";

  if (!row) {
    for (const address of unique) {
      const match = address.match(/^(dealer|service)_([a-z0-9_]+)@/i);
      if (!match) continue;
      const kind = match[1].toLowerCase();
      const key = match[2];
      const [fallback] = await pool.query(
        `${selectSql}
         WHERE email_ai_enabled = 1
           AND (
             id = ?
             OR LOWER(REPLACE(id, '-', '')) = ?
             OR inbound_email = ?
             OR service_inbound_email = ?
           )
         LIMIT 1`,
        [key, key, `dealer_${key}@${address.split("@")[1] || ""}`, address]
      );
      if (fallback[0]) {
        row = fallback[0];
        inboxKind = kind === "service" ? "service" : "sales";
        break;
      }
    }
  } else {
    const hit = unique.find(
      (address) =>
        address === String(row.inbound_email || "").toLowerCase() ||
        address === String(row.service_inbound_email || "").toLowerCase() ||
        /^service_/i.test(address)
    );
    inboxKind =
      hit &&
      (hit === String(row.service_inbound_email || "").toLowerCase() || /^service_/i.test(hit))
        ? "service"
        : "sales";
  }

  if (!row) return null;
  row.inboxKind = inboxKind;
  return row;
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
    providerSource: fields.providerSource || null,
    providerLeadId: fields.providerLeadId || null,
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
  await Conversation.createMessage({
    leadId,
    senderType,
    message: text.slice(0, 5000),
    channel: "email",
  });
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
  const floorRaw = cell(row, "floor_price", "floor", "min_price");
  const floorParsed = floorRaw
    ? Number(String(floorRaw).replace(/[^0-9.]/g, ""))
    : null;
  const minPrice =
    Number.isFinite(floorParsed) && floorParsed > 0 ? floorParsed : null;
  const mapRaw = cell(row, "oem_map_price", "map_price", "oem_map", "map");
  const mapParsed = mapRaw
    ? Number(String(mapRaw).replace(/[^0-9.]/g, ""))
    : null;
  const oemMapPrice =
    Number.isFinite(mapParsed) && mapParsed > 0 ? mapParsed : null;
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
    minPrice: minPrice != null ? minPrice : existing?.minPrice ?? null,
    floorPrice: minPrice != null ? minPrice : existing?.floorPrice ?? null,
    oemMapPrice: oemMapPrice != null ? oemMapPrice : existing?.oemMapPrice ?? null,
    status: existing?.status === "SOLD" ? "LIVE" : existing?.status || "LIVE",
  };
  let savedVehicle = null;
  if (existing && existing.dealershipId === dealer.id) {
    savedVehicle = await MerchandisingVehicle.update(existing.id, payload);
  } else {
    savedVehicle = await MerchandisingVehicle.create(payload);
  }
  const imageUrl = cell(row, "image_url", "image", "photo_url", "photo");
  if (savedVehicle?.id && imageUrl) {
    await MerchandisingVehicle.upsertPrimaryImage(savedVehicle.id, imageUrl);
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

async function saveSoldRow(dealer, row) {
  const phone = normalizePhone(cell(row, "buyer_phone", "phone", "customer_phone"));
  const vin = cell(row, "vin").toUpperCase();
  const stock = cell(row, "stock_number", "stock");
  const soldDate = sqlDate(cell(row, "sold_date", "sale_date", "date"));
  const buyerName = cell(row, "buyer_name", "name", "customer_name");
  const vehicleTitle = cell(row, "vehicle", "vehicle_title", "model");
  if (!phone && !vin && !stock) return "skipped";
  let lead = null;
  if (phone) {
    lead = await markBuyerSold(dealer.id, phone);
    await optOutPhone(dealer.id, phone);
  }
  let vehicle = null;
  if (vin || stock) {
    vehicle = await markVehicleSold(dealer.id, vin || stock);
  }
  // Step 2: nightly / email sold CSV → sold_attribution_log (never twice).
  const { recordSoldAttribution, SOURCES, normalizeVin } = require("./soldAttributionService");
  await recordSoldAttribution({
    dealershipId: dealer.id,
    vin: normalizeVin(vin || vehicle?.vin || ""),
    stockNumber: stock || vehicle?.stockNumber || "",
    vehicleTitle: vehicleTitle || vehicle?.vehicle || lead?.vehicle || "",
    buyerName: buyerName || lead?.customerName || "",
    buyerPhone: phone || lead?.customerPhone || "",
    attributionSource: SOURCES.EMAIL_SOLD,
    soldAt: soldDate || new Date(),
    leadId: lead?.id || null,
  });
  if (!soldDate && !phone && !vin && !stock) return "skipped";
  return "sold";
}

async function processCsv(dealer, files) {
  const counts = {
    cars: 0,
    leadsCreated: 0,
    leadsUpdated: 0,
    service: 0,
    sold: 0,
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
      for (const row of rows) {
        if (rowBucket(kind, row) === "inventory" || kind === "inventory") {
          await saveVehicle(dealer, row);
        }
      }
      if (kind === "inventory") continue;
    }

    if (kind === "sold") {
      for (const row of rows) {
        const outcome = await saveSoldRow(dealer, row);
        if (outcome === "sold") counts.sold += 1;
        else counts.skipped += 1;
      }
      continue;
    }

    for (const row of rows) {
      const bucket = rowBucket(kind, row);
      if (bucket === "inventory") continue;
      if (bucket === "sold") {
        const outcome = await saveSoldRow(dealer, row);
        if (outcome === "sold") counts.sold += 1;
        else counts.skipped += 1;
      } else if (bucket === "leads") {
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
    `SELECT year, make, model, trim, price, min_price, oem_map_price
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
      const map = Number(row.oem_map_price);
      const floor = Number(row.min_price);
      const money = price > 0 ? ` — asking $${price.toLocaleString("en-US")}` : "";
      const mapBit = map > 0 ? ` — MAP $${map.toLocaleString("en-US")} (never below)` : "";
      const floorBit =
        floor > 0 && !(map > 0) ? ` — floor $${floor.toLocaleString("en-US")}` : "";
      return `${name}${money}${mapBit}${floorBit}`;
    })
    .join("\n");
}

async function processXml(dealer, mail, xml) {
  const parsed = parseXmlLead(xml);
  const email = parsed.email || buyerEmail(mail);
  const source = parsed.providerSource || sourceLabel(mail);
  const saved = await saveLead(
    dealer,
    {
      ...parsed,
      email,
      providerSource: parsed.providerSource || (source !== "Email" ? source : ""),
      providerLeadId: parsed.providerLeadId || "",
    },
    source
  );
  if (saved.dropped) {
    if (parsed.providerSource || parsed.providerLeadId) {
      const existing = await Lead.findById(saved.leadId);
      if (existing) {
        await Lead.update(existing.id, {
          ...existing,
          providerSource: parsed.providerSource || existing.providerSource,
          providerLeadId: parsed.providerLeadId || existing.providerLeadId,
        });
      }
    }
    return result("duplicate", { leadId: saved.leadId });
  }
  await addThread(saved.leadId, "CUSTOMER", mail.text || `${parsed.name} asked about ${parsed.vehicle || "a car"}.`);
  const kind = noticeKind(mail);
  const mailed = await emailManager(dealer, kind, { ...parsed, email, source });
  return result("xml_lead", {
    leadId: saved.leadId,
    source,
    providerLeadId: parsed.providerLeadId || null,
    managerEmailSent: Boolean(mailed.sent),
  });
}

async function processPlain(dealer, mail) {
  const fromEmail = buyerEmail(mail);
  const extracted = await askModel(
    'Extract a car-dealership email. Return JSON: {"kind":"spam|lead|question","name":"","phone":"","email":"","vehicle":"","appointment":"","providerSource":"","providerLeadId":"","dealSheet":false}. ' +
      "kind spam means a newsletter, ad, or anything that is not a real buyer. " +
      "kind question means they ask about price, availability, or booking help. " +
      "kind lead means they want to buy or left contact about a car. " +
      "If they ask to book a visit, test drive, or appointment, put the requested time in appointment as clearly as possible (include weekday/date and time when given). " +
      "providerSource and providerLeadId are the original portal name and lead id when present (CarGurus, AutoTrader). " +
      "dealSheet is true only when the email is a deal sheet. Do not invent a phone or email.",
    `From: ${mail.from}\nReply-To: ${mail.replyTo || ""}\nSubject: ${mail.subject}\n\n${mail.text}`
  );
  const kind = String(extracted?.kind || "").toLowerCase();
  if (kind === "spam") return result("spam");
  const labeled = sourceLabel(mail);
  const fields = {
    name: extracted?.name || "",
    phone: extracted?.phone || "",
    email: extracted?.email || fromEmail,
    vehicle: extracted?.vehicle || "",
    appointment: extracted?.appointment || "",
    providerSource: extracted?.providerSource || (labeled !== "Email" ? labeled : ""),
    providerLeadId: extracted?.providerLeadId || "",
    dealSheet: Boolean(extracted?.dealSheet),
    notes: mail.subject || null,
  };
  if (!extracted) {
    const phone = mail.text.match(/\+?\d[\d\s().-]{8,}\d/);
    fields.phone = phone ? phone[0] : "";
    fields.vehicle = mail.subject || "";
  }
  if (!normalizePhone(fields.phone) && !fields.email) return result("needs_ai");

  const recent = await findRecentLead(
    dealer.id,
    normalizePhone(fields.phone),
    fields.email || fromEmail
  );
  const wantsReply =
    kind === "question" ||
    Boolean(recent) ||
    wantsAppointment(mail, fields) ||
    (!kind && String(mail.text || "").includes("?"));

  if (wantsReply) {
    return answerQuestion(dealer, mail, fields, { existingLeadId: recent?.id || null });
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

async function answerQuestion(dealer, mail, fields, options = {}) {
  const fromEmail = buyerEmail(mail) || fields.email || "";
  let leadId = options.existingLeadId || null;
  if (!leadId) {
    const recent = await findRecentLead(dealer.id, normalizePhone(fields.phone), fromEmail);
    leadId = recent?.id || null;
  }
  let created = false;
  if (!leadId) {
    const saved = await saveLead(
      dealer,
      { ...fields, email: fromEmail },
      fields.providerSource || sourceLabel(mail)
    );
    leadId = saved.leadId;
    created = !saved.dropped;
  }
  const kind = noticeKind(mail, fields);
  if (created || kind !== "lead") {
    await emailManager(dealer, kind, { ...fields, email: fromEmail, source: sourceLabel(mail) });
  }
  await addThread(leadId, "CUSTOMER", mail.text || mail.subject);

  // Screen 2: Human Takeover ON → save the email, but do not AI-reply.
  if (await Conversation.isHumanTakeover(leadId)) {
    return result("human_takeover", {
      leadId,
      replySent: false,
      message: "Human Takeover ON — AI reply skipped",
    });
  }

  let history = "";
  try {
    const messages = await Conversation.listByLead(leadId);
    history = (messages || [])
      .slice(-12)
      .map((item) => `${item.senderType}: ${item.message}`)
      .join("\n");
  } catch (err) {
    console.error("[EMAIL] Thread load failed:", err.message);
  }

  let booking = null;
  if (wantsAppointment(mail, fields)) {
    try {
      booking = await bookEmailAppointment({
        dealer,
        leadId,
        mail,
        fields,
        askModel,
      });
    } catch (err) {
      console.error("[EMAIL] Appointment booking failed:", err.message);
    }
  }

  const cars = await inventoryLines(dealer.id);
  const bookingBlock = booking?.prompt
    ? `\nAppointment booking result:\n${booking.prompt}\n`
    : "";
  const reply = await askModel(
    "You reply to a car shopper by email for one dealership. Return JSON {\"reply\":\"\"}. " +
      "Use the prior thread, inventory list, and appointment booking result. Continue naturally. " +
      "If an appointment was booked, confirm that exact date and time. " +
      "If the requested time is taken or outside hours, explain that and offer only the free times listed. " +
      "If the car is not listed, say it is not on the list and offer to help with other cars. " +
      "Never quote below MAP when MAP is listed. Do not invent prices or invent appointment times that are not listed. Keep it under 90 words. Plain text.",
    `Dealership: ${dealer.name}\nInventory:\n${cars}\n${bookingBlock}\nPrior thread:\n${history || "none"}\n\nLatest customer email:\n${mail.text}`
  );
  let text = String(reply?.reply || "").trim();
  if (!text) return result("question_saved", { leadId, replySent: false });
  // Step 14: MAP floor + OEM disclaimer on $ quotes
  try {
    const guarded = await guardAiReply({
      dealershipId: dealer.id,
      text,
      leadId,
      customerText: mail.text || "",
    });
    text = guarded.text;
  } catch (err) {
    console.error("[EMAIL] Compliance guard failed:", err.message);
  }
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
    appointmentBooked: Boolean(booking?.booked),
    appointment: booking?.booked
      ? { date: booking.date, time: booking.time, label: booking.label }
      : null,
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
  if (isAutoReplyMail(mail)) {
    return result("ignored", { reason: "auto_reply" });
  }

  const dealer = await findDealer(extractEmails(mail.to));
  if (!dealer) return result("ignored", { reason: "No dealership for that address" });

  const allowed = await enforceDealerRateLimit(dealer.id, "email_ingest", 60, 3600);
  if (!allowed) {
    return { status: 429, body: { success: false, message: "RATE_LIMIT_EXCEEDED" } };
  }

  const csvFiles = mail.attachments.filter((file) => isCsvAttachment(file) || csvKind(rowsToObjects(file.text)) !== "unknown");
  const xmlFile = mail.attachments.find((file) => isXmlAttachment(file) || isXmlText(file.text));
  const kind =
    dealer.inboxKind === "service"
      ? "service"
      : csvFiles.length
        ? "csv"
        : xmlFile || isXmlText(mail.text)
          ? "xml"
          : "email";
  const claimed = await claimMessage(mail.messageId, dealer.id, kind);
  if (!claimed) return result("already_processed");

  try {
    if (dealer.inboxKind === "service") {
      const outcome = await processServiceCheckIn(dealer, mail, askModel);
      return result(outcome.action, outcome);
    }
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
