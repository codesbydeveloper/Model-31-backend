const { randomUUID } = require("crypto");
const pool = require("../config/database");
const { buyerTierBadges, normalizeBuyerTier } = require("./Lead");

function normalizeChannel(value) {
  const channel = String(value || "")
    .trim()
    .toLowerCase();
  if (channel === "sms" || channel === "text" || channel === "twilio") return "sms";
  if (channel === "email" || channel === "mail") return "email";
  // FE badge: Voice
  if (channel === "call" || channel === "voice" || channel === "phone") return "voice";
  return null;
}

function channelBadge(channel) {
  const normalized = normalizeChannel(channel) || "sms";
  if (normalized === "email") {
    return { channel: "email", channelBadge: "Email", channelLabel: "Email" };
  }
  if (normalized === "voice") {
    return { channel: "voice", channelBadge: "Voice", channelLabel: "Voice" };
  }
  return { channel: "sms", channelBadge: "SMS", channelLabel: "SMS" };
}

function buildCopyNote(row, extras = {}) {
  const lang = String(row.preferred_language || extras.preferredLanguage || "").toLowerCase();
  const spanishTag = lang === "es" || lang.startsWith("es-") ? "[SPANISH CALLER]" : "";
  const sourceCode = String(row.source_code || extras.sourceCode || "").trim() || "DEALER";
  const repName = String(row.salesperson_name || extras.salespersonName || "").trim();
  const sourceLabel =
    sourceCode === "DEALER"
      ? "Billboard: DEALER (pool)"
      : `Billboard: ${sourceCode}${repName ? ` (${repName})` : ""}`;
  const onLot = Boolean(Number(row.on_lot));
  const buyer = buyerTierBadges(row.buyer_tier || extras.buyerTier);
  const ch = channelBadge(extras.channel || row.last_channel || "sms");
  const lines = [
    ...(spanishTag ? [spanishTag] : []),
    `Customer: ${row.customer_name || "Unknown"}`,
    `Phone: ${row.customer_phone || "-"}`,
    `Email: ${row.customer_email || "-"}`,
    `Vehicle: ${row.vehicle || "-"}`,
    `Source: ${sourceLabel}`,
    `Status: ${row.status || "-"}`,
    `Buyer tier: ${buyer.buyerTier}`,
    `VIP ON LOT: ${onLot ? "YES" : "No"}`,
    `Channel: ${ch.channelBadge}`,
    `Last message: ${row.last_message || extras.lastMessage || "-"}`,
  ];
  const duration = extras.voiceDuration ?? row.last_call_duration;
  const summary = String(extras.voiceSummary || row.last_call_summary || "").trim();
  if (duration != null && duration !== "") {
    lines.push(`Call duration: ${Number(duration) || 0}s`);
  }
  if (summary) lines.push(`Call summary: ${summary}`);
  const appointmentLabel = String(extras.appointmentLabel || extras.appointmentTime || "").trim();
  if (appointmentLabel) lines.push(`Appointment: ${appointmentLabel}`);
  return lines.join("\n");
}

function mapThread(row) {
  const channelInfo = channelBadge(
    row.last_channel ||
      (Number(row.sms_count) > 0
        ? "sms"
        : Number(row.voice_count) > 0
          ? "voice"
          : row.customer_email && !row.customer_phone
            ? "email"
            : row.customer_phone
              ? "sms"
              : "email")
  );
  const onLot = Boolean(Number(row.on_lot));
  const sourceCode = String(row.source_code || "").trim() || "DEALER";
  const buyer = buyerTierBadges(row.buyer_tier);
  const channels = Array.from(
    new Set(
      [
        channelInfo.channel,
        Number(row.sms_count) > 0 ? "sms" : null,
        Number(row.email_count) > 0 || row.customer_email ? "email" : null,
        Number(row.voice_count) > 0 ? "voice" : null,
      ].filter(Boolean)
    )
  );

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
    // Step 12 badges
    ...buyer,
    ...channelInfo,
    channels,
    channelBadges: channels.map((c) => channelBadge(c).channelBadge),
    humanTakeover: Boolean(Number(row.human_takeover)),
    onLot,
    onLotAt: row.on_lot_at || null,
    onLotBadge: onLot ? "VIP ON LOT" : "",
    vipOnLot: onLot,
    vipOnLotBadge: onLot ? "🟠 VIP ON LOT" : "",
    preferredLanguage: String(row.preferred_language || "en").toLowerCase() === "es" ? "es" : "en",
    badges: {
      tier: buyer.tierBadge,
      tierLabel: buyer.tierLabel,
      vipOnLot: onLot ? "VIP ON LOT" : null,
      channel: channelInfo.channelBadge,
      channels: channels.map((c) => channelBadge(c).channelBadge),
    },
    salespersonId: row.salesperson_id || null,
    salespersonName: row.salesperson_name || "",
    lastMessage: row.last_message || "",
    copyNote: buildCopyNote(row, {
      channel: channelInfo.channel,
      buyerTier: buyer.buyerTier,
      voiceDuration: row.last_call_duration,
      voiceSummary: row.last_call_summary,
    }),
    voiceDuration: row.last_call_duration != null ? Number(row.last_call_duration) : null,
    voiceSummary: row.last_call_summary || "",
    voiceCallId: row.last_call_id || null,
    voiceRecordingUrl: row.last_call_recording || "",
    voiceTranscript: row.last_call_transcript || "",
    voiceTransferredTo: row.last_call_transferred || "",
    voiceMissed: Boolean(Number(row.last_call_missed)),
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
  return rows.map((row) => {
    const ch = channelBadge(row.channel);
    return {
      id: row.id,
      leadId: row.lead_id,
      senderType: row.sender_type,
      channel: ch.channel,
      channelBadge: ch.channelBadge,
      message: row.message,
      createdAt: row.created_at,
    };
  });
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
        OR l.buyer_tier LIKE ?
        OR EXISTS (
          SELECT 1 FROM conversation_messages cm
          WHERE cm.lead_id = l.id AND cm.message LIKE ?
        ))`
    );
    params.push(like, like, like, like, like, like, like, like, like);
  } else {
    // Inbox default: threads with messages, or VIP on lot.
    where.push(
      `(l.on_lot = 1 OR EXISTS (SELECT 1 FROM conversation_messages cm WHERE cm.lead_id = l.id))`
    );
  }

  const [rows] = await pool.query(
    `SELECT l.id, l.customer_name, l.customer_phone, l.customer_email, l.vehicle, l.source,
      l.source_code, l.locked, l.status, l.on_lot, l.on_lot_at, l.human_takeover,
      l.buyer_tier, l.preferred_language, l.salesperson_id, u.name AS salesperson_name, l.updated_at,
      (SELECT message FROM conversation_messages cm
       WHERE cm.lead_id = l.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message,
      (SELECT cm.channel FROM conversation_messages cm
       WHERE cm.lead_id = l.id AND cm.channel IS NOT NULL
       ORDER BY cm.created_at DESC LIMIT 1) AS last_channel,
      (SELECT COUNT(*) FROM conversation_messages cm
       WHERE cm.lead_id = l.id AND LOWER(COALESCE(cm.channel, '')) IN ('sms', 'text', 'twilio')) AS sms_count,
      (SELECT COUNT(*) FROM conversation_messages cm
       WHERE cm.lead_id = l.id AND LOWER(COALESCE(cm.channel, '')) IN ('email', 'mail')) AS email_count,
      (SELECT COUNT(*) FROM conversation_messages cm
       WHERE cm.lead_id = l.id AND LOWER(COALESCE(cm.channel, '')) IN ('call', 'voice', 'phone')) AS voice_count,
      (SELECT vc.duration_seconds FROM voice_calls vc
       WHERE vc.lead_id = l.id
       ORDER BY COALESCE(vc.ended_at, vc.started_at, vc.created_at) DESC LIMIT 1) AS last_call_duration,
      (SELECT vc.summary FROM voice_calls vc
       WHERE vc.lead_id = l.id
       ORDER BY COALESCE(vc.ended_at, vc.started_at, vc.created_at) DESC LIMIT 1) AS last_call_summary,
      (SELECT vc.id FROM voice_calls vc
       WHERE vc.lead_id = l.id
       ORDER BY COALESCE(vc.ended_at, vc.started_at, vc.created_at) DESC LIMIT 1) AS last_call_id,
      (SELECT vc.recording_url FROM voice_calls vc
       WHERE vc.lead_id = l.id
       ORDER BY COALESCE(vc.ended_at, vc.started_at, vc.created_at) DESC LIMIT 1) AS last_call_recording,
      (SELECT vc.transcript FROM voice_calls vc
       WHERE vc.lead_id = l.id
       ORDER BY COALESCE(vc.ended_at, vc.started_at, vc.created_at) DESC LIMIT 1) AS last_call_transcript,
      (SELECT vc.transferred_to FROM voice_calls vc
       WHERE vc.lead_id = l.id
       ORDER BY COALESCE(vc.ended_at, vc.started_at, vc.created_at) DESC LIMIT 1) AS last_call_transferred,
      (SELECT vc.missed FROM voice_calls vc
       WHERE vc.lead_id = l.id
       ORDER BY COALESCE(vc.ended_at, vc.started_at, vc.created_at) DESC LIMIT 1) AS last_call_missed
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
  // Voice turns are stored as channel = 'voice'. Older rows may still say 'call'.
  const stored =
    normalized === "voice" ? "voice" : normalized === "sms" || normalized === "email" ? normalized : null;
  // created_at has one-second precision, so keep each lead's messages strictly ordered.
  const [latest] = await pool.query(
    `SELECT DATE_FORMAT(DATE_ADD(MAX(created_at), INTERVAL 1 SECOND), '%Y-%m-%d %H:%i:%s') AS next_at
     FROM conversation_messages WHERE lead_id = ?`,
    [leadId]
  );
  await pool.query(
    `INSERT INTO conversation_messages (id, lead_id, sender_type, channel, message, created_at)
     VALUES (?, ?, ?, ?, ?, GREATEST(CURRENT_TIMESTAMP, COALESCE(?, CURRENT_TIMESTAMP)))`,
    [id, leadId, senderType, stored, message, latest[0]?.next_at || null]
  );
  const [rows] = await pool.query(
    `SELECT * FROM conversation_messages WHERE id = ? LIMIT 1`,
    [id]
  );
  const row = rows[0];
  const ch = channelBadge(row.channel);
  return {
    id: row.id,
    leadId: row.lead_id,
    senderType: row.sender_type,
    channel: ch.channel,
    channelBadge: ch.channelBadge,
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
  channelBadge,
  normalizeBuyerTier,
};
