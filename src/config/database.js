require("dotenv").config();
const mysql = require("mysql2/promise");
const { assertAppendOnlySafe } = require("../utils/appendOnlyGuard");

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
});

function wrapQueryFn(fn) {
  return function guardedQuery(sql, params) {
    assertAppendOnlySafe(sql);
    return fn.call(this, sql, params);
  };
}

function wrapConnection(conn) {
  if (!conn || conn.__appendOnlyGuarded) return conn;
  conn.query = wrapQueryFn(conn.query.bind(conn));
  conn.execute = wrapQueryFn(conn.execute.bind(conn));
  conn.__appendOnlyGuarded = true;
  return conn;
}

const rawGetConnection = pool.getConnection.bind(pool);
pool.getConnection = async function getConnectionGuarded() {
  const conn = await rawGetConnection();
  return wrapConnection(conn);
};

pool.query = wrapQueryFn(pool.query.bind(pool));
pool.execute = wrapQueryFn(pool.execute.bind(pool));

async function connectDatabase() {
  const connection = await pool.getConnection();
  try {
    await connection.ping();
    console.log("Database connected successfully");
  } finally {
    connection.release();
  }
}

pool.connectDatabase = connectDatabase;

module.exports = pool;
