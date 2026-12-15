require("dotenv").config();
const mysql = require("mysql2/promise");

const triggers = [
  {
    name: "trg_m31_ledger_no_update",
    sql: `CREATE TRIGGER trg_m31_ledger_no_update
BEFORE UPDATE ON model31_billing_ledger
FOR EACH ROW
SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT = 'model31_billing_ledger is append-only (SOC B2)'`,
  },
  {
    name: "trg_m31_ledger_no_delete",
    sql: `CREATE TRIGGER trg_m31_ledger_no_delete
BEFORE DELETE ON model31_billing_ledger
FOR EACH ROW
SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT = 'model31_billing_ledger is append-only (SOC B2)'`,
  },
  {
    name: "trg_m31_audit_no_update",
    sql: `CREATE TRIGGER trg_m31_audit_no_update
BEFORE UPDATE ON ai_action_audit_log
FOR EACH ROW
SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT = 'ai_action_audit_log is append-only (SOC B2)'`,
  },
  {
    name: "trg_m31_audit_no_delete",
    sql: `CREATE TRIGGER trg_m31_audit_no_delete
BEFORE DELETE ON ai_action_audit_log
FOR EACH ROW
SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT = 'ai_action_audit_log is append-only (SOC B2)'`,
  },
];

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });

  for (const t of triggers) {
    await conn.query(`DROP TRIGGER IF EXISTS ${t.name}`);
    await conn.query(t.sql);
    console.log("Trigger OK:", t.name);
  }

  await conn.query(
    "INSERT IGNORE INTO _migrations (name) VALUES ('083_soc_append_only_lock.sql')"
  );
  console.log("Marked 083");
  await conn.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
