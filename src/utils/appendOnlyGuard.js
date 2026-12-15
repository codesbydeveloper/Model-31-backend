/**
 * B2: Block UPDATE / DELETE / DROP / ALTER on SOC append-only tables.
 * Used when MySQL REVOKE is unavailable on shared hosting.
 */

const APPEND_ONLY_TABLES = [
  "model31_billing_ledger",
  "ai_action_audit_log",
];

const DANGEROUS =
  /\b(UPDATE|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE)\b/i;

function mentionsAppendOnlyTable(sql) {
  const lower = String(sql || "").toLowerCase();
  return APPEND_ONLY_TABLES.some((table) => lower.includes(table.toLowerCase()));
}

function assertAppendOnlySafe(sql) {
  const text = String(sql || "");
  if (!DANGEROUS.test(text)) return;
  if (!mentionsAppendOnlyTable(text)) return;
  const err = new Error(
    "Append-only refusal (SOC B2): UPDATE/DELETE/DROP/ALTER blocked on model31_billing_ledger and ai_action_audit_log"
  );
  err.code = "APPEND_ONLY_REFUSED";
  err.statusCode = 403;
  throw err;
}

module.exports = {
  APPEND_ONLY_TABLES,
  assertAppendOnlySafe,
};
