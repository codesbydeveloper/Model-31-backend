const pool = require("../config/database");

// Job 3 Step 2: automatic salesperson codes.
// Rule A: dealership code is always DEALER (general pool) — not a user row.
// Rule B: salesperson codes are REP_01, REP_02… and are never reused.

const DEALER_CODE = "DEALER";

function formatRepCode(seq) {
  const n = Math.max(1, Number(seq) || 1);
  return `REP_${String(n).padStart(2, "0")}`;
}

function normalizeRepCode(value) {
  const upper = String(value || "").trim().toUpperCase();
  if (!upper) return "";
  // Rule I: allow "code: rep_01", "REP01", "rep_01", extra spaces.
  if (/\bDEALER\b/.test(upper) || upper.replace(/[^A-Z0-9]/g, "") === "DEALER") {
    return DEALER_CODE;
  }
  const match =
    upper.match(/\bREP\s*[_\s-]?\s*0*(\d+)\b/) ||
    upper.replace(/[^A-Z0-9]/g, "").match(/REP0*(\d+)/);
  if (!match) return "";
  return formatRepCode(Number(match[1]));
}

/**
 * Atomically take the next never-reused REP_XX for a dealership.
 * Uses dealerships.next_rep_seq (bumped forever, even if a rep is deleted).
 */
async function takeNextRepCode(dealershipId) {
  if (!dealershipId) return null;
  const [updated] = await pool.query(
    `UPDATE dealerships
     SET next_rep_seq = LAST_INSERT_ID(next_rep_seq) + 1
     WHERE id = ?`,
    [dealershipId]
  );
  if (!updated.affectedRows) return null;
  const [rows] = await pool.query(`SELECT LAST_INSERT_ID() AS seq`);
  const seq = Number(rows[0]?.seq) || 1;
  return formatRepCode(seq);
}

async function assignRepCodeToUser(userId, dealershipId) {
  if (!userId || !dealershipId) return null;
  const [existing] = await pool.query(
    `SELECT rep_code FROM users WHERE id = ? LIMIT 1`,
    [userId]
  );
  if (existing[0]?.rep_code) return existing[0].rep_code;

  const code = await takeNextRepCode(dealershipId);
  if (!code) return null;

  try {
    await pool.query(
      `UPDATE users SET rep_code = ?, is_active = COALESCE(is_active, 1) WHERE id = ? AND (rep_code IS NULL OR rep_code = '')`,
      [code, userId]
    );
  } catch (err) {
    // Unique clash is extremely unlikely with next_rep_seq; retry once.
    if (err && err.code === "ER_DUP_ENTRY") {
      const retry = await takeNextRepCode(dealershipId);
      if (!retry) return null;
      await pool.query(
        `UPDATE users SET rep_code = ?, is_active = COALESCE(is_active, 1) WHERE id = ? AND (rep_code IS NULL OR rep_code = '')`,
        [retry, userId]
      );
      const [again] = await pool.query(`SELECT rep_code FROM users WHERE id = ? LIMIT 1`, [userId]);
      return again[0]?.rep_code || retry;
    }
    throw err;
  }

  const [saved] = await pool.query(`SELECT rep_code FROM users WHERE id = ? LIMIT 1`, [userId]);
  return saved[0]?.rep_code || code;
}

async function ensureSalespersonRepCode(user) {
  if (!user || user.role !== "Salesperson" || !user.dealershipId) return user;
  if (user.repCode) return user;
  const code = await assignRepCodeToUser(user.id, user.dealershipId);
  return { ...user, repCode: code, isActive: user.isActive !== false };
}

/**
 * Backfill any existing Salesperson rows that are missing a rep_code.
 * Ordered by created_at so older staff get lower numbers first.
 */
async function backfillMissingRepCodes(dealershipId = null) {
  const params = [];
  let sql = `
    SELECT id, dealership_id
    FROM users
    WHERE role = 'Salesperson'
      AND dealership_id IS NOT NULL
      AND (rep_code IS NULL OR rep_code = '')
  `;
  if (dealershipId) {
    sql += ` AND dealership_id = ?`;
    params.push(dealershipId);
  }
  sql += ` ORDER BY created_at ASC, id ASC`;

  const [rows] = await pool.query(sql, params);
  const assigned = [];
  for (const row of rows) {
    const code = await assignRepCodeToUser(row.id, row.dealership_id);
    if (code) assigned.push({ userId: row.id, dealershipId: row.dealership_id, repCode: code });
  }
  return assigned;
}

async function findSalespersonByRepCode(dealershipId, code) {
  const normalized = normalizeRepCode(code);
  if (!dealershipId || !normalized || normalized === DEALER_CODE) return null;
  const [rows] = await pool.query(
    `SELECT id, name, email, phone, role, dealership_id, rep_code, is_active, status
     FROM users
     WHERE dealership_id = ?
       AND role = 'Salesperson'
       AND rep_code = ?
     LIMIT 1`,
    [dealershipId, normalized]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone || "",
    role: row.role,
    dealershipId: row.dealership_id,
    repCode: row.rep_code,
    isActive: Boolean(Number(row.is_active)),
    status: row.status,
  };
}

module.exports = {
  DEALER_CODE,
  formatRepCode,
  normalizeRepCode,
  takeNextRepCode,
  assignRepCodeToUser,
  ensureSalespersonRepCode,
  backfillMissingRepCodes,
  findSalespersonByRepCode,
};
