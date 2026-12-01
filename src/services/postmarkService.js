function defaultFromAddress() {
  const from = String(process.env.POSTMARK_FROM || "").trim();
  if (from) return from;
  const domain = String(process.env.POSTMARK_FROM_DOMAIN || process.env.EMAIL_AI_DOMAIN || "")
    .trim()
    .replace(/^@/, "");
  if (domain) return `noreply@${domain}`;
  return "";
}

function postmarkConfig() {
  const token = String(process.env.POSTMARK_SERVER_TOKEN || "").trim();
  const from = defaultFromAddress();
  return { token, from, ready: Boolean(token) };
}

async function sendDealSheetEmail({ to, customerName, phone, sheet }) {
  const { token, from, ready } = postmarkConfig();
  if (!ready) {
    console.log("[HERE] Postmark is not in .env yet; skip deal-sheet email.");
    return { sent: false, skipped: true };
  }
  const recipient = String(to || "").trim();
  if (!recipient) {
    console.log("[HERE] Manager email is missing; skip deal-sheet email.");
    return { sent: false, skipped: true };
  }

  const name = String(customerName || "Customer").trim() || "Customer";
  const body = [`VIP ON LOT (${phone || "unknown number"})`, String(sheet || "").trim()]
    .filter(Boolean)
    .join("\n");

  try {
    const response = await fetch("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": token,
      },
      body: JSON.stringify({
        From: from,
        To: recipient,
        Subject: `VIP ON LOT: ${name}`,
        TextBody: body,
        MessageStream: "outbound",
      }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("[HERE] Postmark failed:", data?.Message || data?.ErrorCode || response.status);
      return { sent: false, skipped: false };
    }
    console.log(`[HERE] Deal sheet emailed to ${recipient}.`);
    return { sent: true, skipped: false };
  } catch (err) {
    console.error("[HERE] Postmark failed:", err.message);
    return { sent: false, skipped: false };
  }
}

async function sendTextEmail({ to, subject, text, from: fromOverride }) {
  const { token, from: fallbackFrom, ready } = postmarkConfig();
  if (!ready) {
    console.log("[EMAIL] Postmark is not in .env yet; skip email.");
    return { sent: false, skipped: true };
  }
  const sender = String(fromOverride || fallbackFrom || "").trim();
  if (!sender) {
    console.log("[EMAIL] From address is missing; skip email.");
    return { sent: false, skipped: true };
  }
  const recipient = String(to || "").trim();
  if (!recipient) {
    console.log("[EMAIL] Recipient is missing; skip email.");
    return { sent: false, skipped: true };
  }

  try {
    const response = await fetch("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": token,
      },
      body: JSON.stringify({
        From: sender,
        To: recipient,
        Subject: String(subject || "Model 31").slice(0, 200),
        TextBody: String(text || ""),
        MessageStream: "outbound",
      }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("[EMAIL] Postmark failed:", data?.Message || data?.ErrorCode || response.status);
      return { sent: false, skipped: false };
    }
    console.log(`[EMAIL] Sent from ${sender} to ${recipient}.`);
    return { sent: true, skipped: false };
  } catch (err) {
    console.error("[EMAIL] Postmark failed:", err.message);
    return { sent: false, skipped: false };
  }
}

module.exports = { postmarkConfig, sendDealSheetEmail, sendTextEmail };
