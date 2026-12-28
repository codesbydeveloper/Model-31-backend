/**
 * B7: close a voice call into the lead Inbox.
 * Duration, summary, transcript, Copy Note fields, and booked-appointment visit.
 */
const pool = require("../config/database");
const Lead = require("../models/Lead");
const Appointment = require("../models/Appointment");
const Conversation = require("../models/Conversation");
const {
  recordVerifiedShowroomVisit,
  VISIT_TYPES,
} = require("./attributionTracker");
const { gateInboundEvent, auditSuccessfulTurn } = require("./m31IntegrityService");

function secondsBetween(start, end) {
  const from = start ? new Date(start).getTime() : NaN;
  const to = end ? new Date(end).getTime() : Date.now();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 0;
  return Math.max(0, Math.round((to - from) / 1000));
}

function buildSummary(messages, lead, call) {
  const buyerLines = messages
    .filter((row) => String(row.sender_type || "").toUpperCase() === "CUSTOMER")
    .map((row) => String(row.message || "").trim())
    .filter(Boolean);
  const bits = [];
  if (lead?.vehicle) bits.push(`Asked about ${lead.vehicle}.`);
  if (buyerLines.length) bits.push(`Buyer said: ${buyerLines.slice(0, 3).join(" / ")}`);
  else bits.push("Buyer called the dealership.");
  if (call?.transferred_to) bits.push(`Transferred to ${call.transferred_to}.`);
  if (Number(call?.missed)) {
    const afterHours = String(call?.booking_memory || "").includes("after_hours");
    bits.push(afterHours ? "After-hours callback requested." : "Transfer missed. Message taken.");
  }
  return bits.join(" ").slice(0, 500);
}

/**
 * conversation_messages.created_at and voice_calls.created_at share the database clock;
 * voice_calls.started_at is UTC, so it cannot bound these rows.
 */
async function loadCallMessages(leadId, callId) {
  if (!leadId) return [];
  const [rows] = await pool.query(
    `SELECT m.sender_type, m.message, m.created_at
     FROM conversation_messages m
     JOIN voice_calls c ON c.id = ?
     WHERE m.lead_id = ? AND LOWER(COALESCE(m.channel, '')) IN ('voice', 'call', 'phone')
       AND m.created_at >= c.created_at
     ORDER BY m.created_at ASC`,
    [callId, leadId]
  );
  let start = 0;
  rows.forEach((row, i) => {
    if (String(row.message || "").startsWith("Voice call ended.")) start = i + 1;
  });
  return rows.slice(start);
}

async function ensureAppointmentVisit(call, lead) {
  if (!call?.lead_id || !lead?.customerPhone) return null;
  const appointment = await Appointment.findByLead(call.lead_id);
  if (!appointment) return null;
  try {
    return await recordVerifiedShowroomVisit({
      dealershipId: call.dealership_id,
      customerPhone: lead.customerPhone,
      visitType: VISIT_TYPES.BOOKED_APPOINTMENT,
      vehicleDiscussed: appointment.vehicle || lead.vehicle || null,
    });
  } catch (err) {
    console.error("[VOICE] Appointment visit log failed:", err.message);
    return null;
  }
}

async function finalizeVoiceCall(callId, extras = {}) {
  const [rows] = await pool.query(`SELECT * FROM voice_calls WHERE id = ? LIMIT 1`, [callId]);
  const call = rows[0] || null;
  if (!call) return null;

  const endedAt = call.ended_at || new Date();
  let sqlDuration = 0;
  try {
    const [diff] = await pool.query(
      `SELECT TIMESTAMPDIFF(SECOND, started_at, COALESCE(ended_at, UTC_TIMESTAMP())) AS secs
       FROM voice_calls WHERE id = ? LIMIT 1`,
      [callId]
    );
    sqlDuration = Number(diff[0]?.secs) || 0;
  } catch (err) {
    sqlDuration = secondsBetween(call.started_at, endedAt);
  }
  const duration =
    extras.durationSeconds != null && Number(extras.durationSeconds) >= 0
      ? Number(extras.durationSeconds)
      : Number(call.duration_seconds) > 0
        ? Number(call.duration_seconds)
        : sqlDuration;
  const status = extras.status || call.status || "completed";
  const recordingUrl = normalizeRecordingUrl(extras.recordingUrl || call.recording_url) || null;

  if (call.summary) {
    await pool.query(
      `UPDATE voice_calls
       SET duration_seconds = ?,
           status = ?,
           ended_at = COALESCE(ended_at, UTC_TIMESTAMP()),
           recording_url = COALESCE(?, recording_url)
       WHERE id = ?`,
      [duration, status, recordingUrl, callId]
    );
    if (call.lead_id) {
      const inboxLine = `Voice call ended. Duration ${duration}s. ${call.summary}`;
      const [ended] = await pool.query(
        `SELECT m.id, m.message FROM conversation_messages m
         JOIN voice_calls c ON c.id = ?
         WHERE m.lead_id = ? AND m.channel = 'voice' AND m.message LIKE 'Voice call ended.%'
           AND m.created_at >= c.created_at
         ORDER BY m.created_at ASC`,
        [callId, call.lead_id]
      );
      const own = ended.find((row) => String(row.message).endsWith(call.summary));
      if (own) {
        await pool.query(`UPDATE conversation_messages SET message = ? WHERE id = ?`, [inboxLine, own.id]);
      }
    }
    return { callId, leadId: call.lead_id, durationSeconds: duration, summary: call.summary, alreadyClosed: true };
  }

  const lead = call.lead_id ? await Lead.findById(call.lead_id) : null;
  const messages = await loadCallMessages(call.lead_id, callId);
  const rawTranscript = messages
    .map((row) => `${row.sender_type}: ${row.message}`)
    .join("\n")
    .slice(0, 20000);
  let transcript = rawTranscript;
  let transcriptBlocked = false;
  try {
    const gate = await gateInboundEvent({
      dealershipId: call.dealership_id,
      channel: "voice",
      text: rawTranscript || "empty transcript",
      authorId: call.from_number || "buyer",
      leadId: call.lead_id || null,
      correlationId: callId,
    });
    transcriptBlocked = Boolean(gate.blocked);
    if (transcriptBlocked) transcript = "Transcript held by the safety filter.";
    await auditSuccessfulTurn({
      dealershipId: call.dealership_id,
      channel: "voice",
      text: transcriptBlocked ? "transcript blocked" : rawTranscript || "empty transcript",
      authorId: call.from_number || "buyer",
      leadId: call.lead_id || null,
      correlationId: callId,
      reasonCode: transcriptBlocked ? "VOICE_TRANSCRIPT_BLOCKED" : "VOICE_TRANSCRIPT",
      screen4Flagged: Boolean(gate.flagForScreen4),
      modelOutput: {
        blocked: transcriptBlocked,
        flagForScreen4: Boolean(gate.flagForScreen4),
        chars: rawTranscript.length,
      },
    });
  } catch (err) {
    console.error("[VOICE] Transcript firewall failed:", err.message);
  }
  const summary = buildSummary(messages, lead, call);
  const inboxLine = `Voice call ended. Duration ${duration}s. ${summary}`;

  await pool.query(
    `UPDATE voice_calls
     SET duration_seconds = ?,
         summary = ?,
         transcript = ?,
         status = ?,
         ended_at = COALESCE(ended_at, UTC_TIMESTAMP()),
         recording_url = COALESCE(?, recording_url)
     WHERE id = ?`,
    [duration, summary, transcript || null, status, recordingUrl, callId]
  );

  if (call.lead_id) {
    await Conversation.createMessage({
      leadId: call.lead_id,
      senderType: "AI",
      message: inboxLine,
      channel: "voice",
    });
    await pool.query(`UPDATE leads SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [call.lead_id]);
  }

  const visit = await ensureAppointmentVisit(call, lead);

  // Step 7: Background post-call AI judge (never blocks hangup response).
  if (call.dealership_id && messages.length >= 2) {
    const { gradeAndLearnFromConversation } = require("./brain/voiceSelfImprover");
    gradeAndLearnFromConversation({
      dealershipId: call.dealership_id,
      leadId: call.lead_id || null,
      callId,
      channel: "voice",
      transcript: messages.map((m) => ({
        role: m.sender_type === "AI" ? "assistant" : "user",
        text: m.message,
      })),
      durationSec: duration,
      appointmentBooked: Boolean(visit),
    }).catch((err) => console.error("[SELF-LEARN] Voice judge failed:", err.message));
  }

  return {
    callId,
    leadId: call.lead_id,
    durationSeconds: duration,
    summary,
    inboxLine,
    visit,
    alreadyClosed: false,
  };
}

function normalizeRecordingUrl(value) {
  const url = String(value || "").trim();
  if (!url) return "";
  if (/\.(mp3|wav)(\?|$)/i.test(url)) return url.slice(0, 500);
  return `${url}.mp3`.slice(0, 500);
}

async function saveRecordingUrl(callId, recordingUrl) {
  const url = normalizeRecordingUrl(recordingUrl);
  if (!callId || !url) return null;
  await pool.query(`UPDATE voice_calls SET recording_url = ? WHERE id = ?`, [url, callId]);
  return url;
}

async function latestVoiceCallForLead(leadId) {
  if (!leadId) return null;
  const [rows] = await pool.query(
    `SELECT id, lead_id, duration_seconds, summary, transcript, recording_url,
            status, transferred_to, missed, ended_at
     FROM voice_calls
     WHERE lead_id = ?
     ORDER BY COALESCE(ended_at, started_at, created_at) DESC
     LIMIT 1`,
    [leadId]
  );
  return rows[0] || null;
}

module.exports = {
  finalizeVoiceCall,
  latestVoiceCallForLead,
  saveRecordingUrl,
  normalizeRecordingUrl,
  buildSummary,
};
