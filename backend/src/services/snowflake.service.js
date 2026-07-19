import snowflake from "snowflake-sdk";
import { config } from "../config/env.js";

const MAX_ROWS = 200;
const READ_ONLY_START = /^(SELECT|SHOW|DESCRIBE|DESC|WITH|EXPLAIN)\b/i;
const BLOCKED_SQL = /\b(ALTER|CALL|COPY|CREATE|DELETE|DROP|GET|GRANT|INSERT|MERGE|PUT|REMOVE|REVOKE|TRUNCATE|UPDATE|USE)\b/i;

function validateReadOnlySql(sql) {
  const raw = String(sql || "").trim().replace(/;$/, "");
  // Strip comments before keyword checks so Claude-generated SQL with leading comments passes
  const stripped = raw.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!stripped || stripped.includes(";")) throw new Error("Only one SQL statement is allowed.");
  if (!READ_ONLY_START.test(stripped) || BLOCKED_SQL.test(stripped)) {
    throw new Error("Only read-only SELECT, SHOW, DESCRIBE, WITH, and EXPLAIN statements are allowed.");
  }
  return raw;
}

function connect() {
  const connection = snowflake.createConnection({ ...config.snowflake, application: "snowflake-data-quality-copilot" });
  return new Promise((resolve, reject) => connection.connect((error) => (error ? reject(error) : resolve(connection))));
}

function execute(connection, sqlText) {
  return new Promise((resolve, reject) => {
    connection.execute({
      sqlText,
      complete(error, statement, rows) {
        if (error) reject(error);
        else resolve({
          rows: (rows || []).slice(0, MAX_ROWS),
          queryId: statement.getQueryId?.(),
          sql: statement.getSqlText?.() || sqlText
        });
      }
    });
  });
}

function destroy(connection) {
  return new Promise((resolve) => connection.destroy(() => resolve()));
}

const CONNECT_TIMEOUT_MS = 30_000;

export async function executeReadOnlyQuery(sql) {
  let safeSql;
  try {
    safeSql = validateReadOnlySql(sql);
  } catch (error) {
    return { ok: false, error: error.message, durationMs: 0 };
  }

  const startedAt = Date.now();
  let connection;
  try {
    connection = await Promise.race([
      connect(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Snowflake connection timed out (30 s)")), CONNECT_TIMEOUT_MS)
      ),
    ]);
    const result = await execute(connection, safeSql);
    return {
      ok: true,
      ...result,
      warehouse: config.snowflake.warehouse,
      rowsReturned: result.rows.length,
      rowLimit: MAX_ROWS,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return { ok: false, error: error.message, durationMs: Date.now() - startedAt };
  } finally {
    if (connection) await destroy(connection).catch(() => {});
  }
}
