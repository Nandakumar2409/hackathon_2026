import sql from "mssql";
import { config } from "../config/env.js";

const MAX_ROWS = 200;
const READ_ONLY_START = /^(SELECT|WITH)\b/i;
const BLOCKED_SQL = /\b(ALTER|CREATE|DELETE|DROP|EXEC|EXECUTE|GRANT|INSERT|MERGE|REVOKE|TRUNCATE|UPDATE|USE)\b/i;

let pool = null;

async function getPool() {
  if (pool) return pool;
  pool = await sql.connect({
    server:            config.mssql.host,
    port:              Number(config.mssql.port),
    database:          config.mssql.database,
    user:              config.mssql.username,
    password:          config.mssql.password,
    connectionTimeout: 15_000,
    requestTimeout:    30_000,
    options: {
      encrypt:                config.mssql.encrypt,
      trustServerCertificate: config.mssql.trustServerCertificate,
      enableArithAbort:       true,
    },
  });
  return pool;
}

// Invalidate the pool on connection errors so the next call reconnects
sql.on("error", () => { pool = null; });

function validateReadOnlySql(rawSql) {
  const raw = String(rawSql || "").trim().replace(/;$/, "");
  // Strip comments before keyword validation
  const stripped = raw.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!stripped || stripped.includes(";")) throw new Error("Only one SQL statement is allowed.");
  if (!READ_ONLY_START.test(stripped) || BLOCKED_SQL.test(stripped)) {
    throw new Error("Only read-only SELECT statements are allowed on SQL Server.");
  }
  return raw;
}

export async function executeReadOnlyQuery(rawSql) {
  let safeSql;
  try {
    safeSql = validateReadOnlySql(rawSql);
  } catch (error) {
    return { ok: false, error: error.message, durationMs: 0 };
  }

  const startedAt = Date.now();
  try {
    const connection = await getPool();
    const result = await connection.request().query(safeSql);
    const rows = (result.recordset || []).slice(0, MAX_ROWS);
    return {
      ok: true,
      rows,
      rowsReturned: rows.length,
      rowLimit: MAX_ROWS,
      database: config.mssql.database,
      schema: config.mssql.schema,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    pool = null; // reset so next call attempts a fresh connection
    return { ok: false, error: error.message, durationMs: Date.now() - startedAt };
  }
}
