const { randomUUID } = require("crypto");
const pool = require("../config/database");

function normalizeChannel(value) {
  const channel = String(value || "")
    .trim()
    .toLowerCase();
  if (channel === "sms" || channel === "email" || channel === "call") return channel;
  return null;
}

function buildCopyNote(row, extras = {}) {
  const sourceCode = String(row.source_code || extras.sourceCode || "").trim() || "DEALER";
  const repName = String(row.salesperson_name || extras.salespersonName || "").trim();
  const sourceLabel =
    sourceCode === "DEALER"
      ? "Billboard: DEALER (pool)"
      : `Billboard: ${sourceCode}${repName ? ` (${repName})` : ""}`;
  const onLot = Boolean(Number(row.on_lot));
  const lines = [
    `Customer: ${row.customer_name || "Unknown"}`,
    `Phone: ${row.customer_phone || "-"}`,
    `Email: ${row.customer_email || "-"}`,
    `Vehicle: ${row.vehicle || "-"}`,
    `Source: ${sourceLabel}`,
    `Status: ${row.status || "-"}`,
    `VIP ON LOT: ${onLot ? "YES" : "No"}`,
    `Channel: ${extras.channel || row.last_channel || "sms"}`,
    `Last message: ${row.last_message || extras.lastMessage || "-"}`,
  ];
  return lines.join("\n");
}

function mapThread(row) {
  const channel =
    normalizeChannel(row.last_channel) ||
    (Number(row.sms_count) > 0
      ? "sms"
      : row.customer_email && !row.customer_phone
        ? "email"
        : row.customer_phone
          ? "sms"
          : "email");
  const onLot = Boolean(Number(row.on_lot));
  const sourceCode = String(row.source_code || "").trim() || "DEALER";
  return {
    leadId: row.id,
    customerName: row.customer_name,
    customerPhone: row.customer_phone || "",
    customerEmail: row.customer_email || "",
    vehicle: row.vehicle || "",
    source: row.source || "",
    sourceCode,
    locked: Boolean(Number(row.locked)),
    status: row.status,
    channel,
    channels: Array.from(
      new Set(
        [channel, Number(row.sms_count) > 0 ? "sms" : null, row.customer_email ? "email" : null].filter(
          Boolean
        )
      )
    ),
    humanTakeover: Boolean(Number(row.human_takeover)),
    onLot,
    onLotAt: row.on_lot_at || null,
    onLotBadge: onLot ? "VIP ON LOT" : "",
    vipOnLot: onLot,
    salespersonId: row.salesperson_id || null,
    salespersonName: row.salesperson_name || "",
    lastMessage: row.last_message || "",
    copyNote: buildCopyNote(row, { channel }),
    updatedAt: row.updated_at,
  };
}

async function listByLead(leadId, search = "") {
  const where = ["lead_id = ?"];
  const params = [leadId];
  const q = String(search || "").trim();
  if (q) {
    where.push("message LIKE ?");
    params.push(`%${q}%`);
  }
  const [rows] = await pool.query(
    `SELECT * FROM conversation_messages WHERE ${where.join(" AND ")} ORDER BY created_at ASC`,
    params
  );
  return rows.map((row) => ({
    id: row.id,
    leadId: row.lead_id,
    senderType: row.sender_type,
    channel: normalizeChannel(row.channel),
    message: row.message,
    createdAt: row.created_at,
  }));
}

async function listConversationLeads(dealershipId, search = "") {
  const where = ["l.dealership_id = ?"];
  const params = [dealershipId];
  const q = String(search || "").trim();
  if (q) {
    const like = `%${q}%`;
    where.push(
      `(l.id LIKE ?
        OR l.customer_name LIKE ?
        OR l.customer_phone LIKE ?
        OR l.customer_email LIKE ?
        OR l.vehicle LIKE ?
        OR l.source LIKE ?
        OR l.source_code LIKE ?
        OR EXISTS (
          SELECT 1 FROM conversation_messages cm
          WHERE cm.lead_id = l.id AND cm.message LIKE ?
        ))`
    );
    params.push(like, like, like, like, like, like, like, like);
  } else {
    // Inbox default: threads with messages, or VIP on lot.
    where.push(
      `(l.on_lot = 1 OR EXISTS (SELECT 1 FROM conversation_messages cm WHERE cm.lead_id = l.id))`
    );
  }

  const [rows] = await pool.query(
    `SELECT l.id, l.customer_name, l.customer_phone, l.customer_email, l.vehicle, l.source,
      l.source_code, l.locked, l.status, l.on_lot, l.on_lot_at, l.human_takeover,
      l.salesperson_id, u.name AS salesperson_name, l.updated_at,
      (SELECT message FROM conversation_messages cm
       WHERE cm.lead_id = l.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message,
      (SELECT cm.channel FROM conversation_messages cm
       WHERE cm.lead_id = l.id AND cm.channel IS NOT NULL
       ORDER BY cm.created_at DESC LIMIT 1) AS last_channel,
      (SELECT COUNT(*) FROM sms_messages s WHERE s.lead_id = l.id) AS sms_count
     FROM leads l
     LEFT JOIN users u ON u.id = l.salesperson_id
     WHERE ${where.join(" AND ")}
     ORDER BY l.on_lot DESC, l.updated_at DESC`,
    params
  );
  return rows.map(mapThread);
}

async function createMessage({ leadId, senderType, message, channel = null }) {
  const id = `msg_${randomUUID().slice(0, 8)}`;
  const normalized = normalizeChannel(channel);
  await pool.query(
    `INSERT INTO conversation_messages (id, lead_id, sender_type, channel, message)
     VALUES (?, ?, ?, ?, ?)`,
    [id, leadId, senderType, normalized, message]
  );
  const [rows] = await pool.query(
    `SELECT * FROM conversation_messages WHERE id = ? LIMIT 1`,
    [id]
  );
  const row = rows[0];
  return {
    id: row.id,
    leadId: row.lead_id,
    senderType: row.sender_type,
    channel: normalizeChannel(row.channel),
    message: row.message,
    createdAt: row.created_at,
  };
}

async function isHumanTakeover(leadId) {
  if (!leadId) return false;
  const [rows] = await pool.query(
    `SELECT human_takeover FROM leads WHERE id = ? LIMIT 1`,
    [leadId]
  );
  return Boolean(Number(rows[0]?.human_takeover));
}

module.exports = {
  listByLead,
  listConversationLeads,
  createMessage,
  buildCopyNote,
  isHumanTakeover,
  normalizeChannel,
};
