/**
 * Source Reader Service
 * ─────────────────────
 * Determines whether a data source (identified from transformation mapping
 * metadata) is a FILE or a DATABASE, then fetches all its records.
 *
 * Supported source types:
 *   DATABASE  → pyodbc via a spawned Python process (ODBC connection string)
 *               Falls back to Snowflake or SQL Server connectors when pyodbc
 *               connection strings are not available.
 *   FILE      → CSV/TSV, Excel, JSON/JSONL read through the existing
 *               file-source + file-schema-inferrer pipeline (GitHub / SharePoint / local)
 *
 * The caller receives a normalised structure:
 * {
 *   ok:      true,
 *   source:  "database" | "file",
 *   rows:    [ { COL: value, ... }, ... ],   // keys uppercased
 *   columns: ["COL1", "COL2", ...],
 *   count:   N,
 *   label:   "friendly description of what was read",
 * }
 *
 * On error returns: { ok: false, error: "message" }
 */

import { spawn }  from "node:child_process";
import os         from "node:os";
import path       from "node:path";
import fs         from "node:fs/promises";
import { randomUUID } from "node:crypto";

import { config }              from "../config/env.js";
import { detectFileSourceType, fetchFileBuffer } from "./file-source.service.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }     from "./mssql.service.js";

// ── Constants ─────────────────────────────────────────────────────────────────

const PYTHON_SCRIPT = path.resolve(
  new URL(".", import.meta.url).pathname,
  "../python/pyodbc_connector.py"
);

const ROW_LIMIT = 100_000;  // safety cap for in-memory comparison

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Read all records from the given source as identified in a transformation mapping.
 *
 * @param {object} mapping         – row from transformation_mappings
 * @param {string} dbType          – "snowflake" | "mssql" (default connector when ODBC not configured)
 * @param {object} [watermark]     – optional CDC watermark filter
 * @param {string} watermark.column    – column name (e.g. "UPDATED_AT")
 * @param {string} watermark.operator  – ">" | ">=" | "=" | "<" | "<="
 * @param {string} watermark.value     – watermark value (ISO timestamp or number as string)
 * @param {string} [watermark.orderBy] – ORDER BY clause (e.g. "UPDATED_AT ASC")
 * @returns {Promise<{ ok, source, rows, columns, count, label, maxWatermark? }|{ ok, error }>}
 */
export async function readSourceRecords(mapping, dbType = "snowflake", watermark = null) {
  const {
    source_database: srcDb,
    source_schema:   srcSchema,
    source_table:    srcTable,
    repository_id:   repoId,
  } = mapping;

  // ── Detect source type ────────────────────────────────────────────────────
  const fileType = detectFileSourceType(srcDb);

  if (fileType) {
    // Files don't support watermark-filtered reads — return all rows and let
    // the caller filter in-memory by the watermark column
    return _readFromFile(srcDb, fileType, repoId);
  }

  return _readFromDatabase(srcDb, srcSchema, srcTable, dbType, watermark);
}

// ── File reader ───────────────────────────────────────────────────────────────

async function _readFromFile(location, fileType, repositoryId) {
  try {
    const buf = await fetchFileBuffer(location, fileType, repositoryId);
    if (!buf) {
      return { ok: false, error: `Cannot fetch file: ${location}` };
    }

    const filename = location.split(/[/\\]/).pop() || "source_file";
    const ext      = filename.split(".").pop().toLowerCase();

    let rows    = [];
    let columns = [];

    if (ext === "csv" || ext === "tsv") {
      ({ rows, columns } = _parseCsv(buf.toString("utf-8"), ext === "tsv" ? "\t" : ","));
    } else if (ext === "json" || ext === "jsonl") {
      ({ rows, columns } = _parseJsonFile(buf.toString("utf-8")));
    } else if (ext === "xlsx" || ext === "xls") {
      ({ rows, columns } = await _parseExcel(buf));
    } else {
      return { ok: false, error: `Unsupported file extension: ${ext} (${location})` };
    }

    return {
      ok:      true,
      source:  "file",
      rows:    rows.slice(0, ROW_LIMIT),
      columns,
      count:   Math.min(rows.length, ROW_LIMIT),
      label:   filename,
    };
  } catch (err) {
    return { ok: false, error: `File read failed for "${location}": ${err.message}` };
  }
}

// ── Database reader ───────────────────────────────────────────────────────────

async function _readFromDatabase(srcDb, srcSchema, srcTable, defaultDbType, watermark = null) {
  if (!srcTable) {
    return { ok: false, error: "source_table is not specified in the mapping" };
  }

  // 1. Try pyodbc if ODBC connection string is configured for this source
  const odbcConnStr = _resolveOdbcConnectionString(srcDb);
  if (odbcConnStr) {
    const schemaTable = srcSchema ? `${srcSchema}.${srcTable}` : srcTable;
    return _readViaPyodbc(odbcConnStr, schemaTable, watermark);
  }

  // 2. Fall back to built-in Snowflake or SQL Server connector
  const resolvedDbType = _resolveDbType(srcDb, defaultDbType);
  return _readViaWarehouseConnector(srcSchema, srcTable, resolvedDbType, watermark);
}

// ── pyodbc path (via Python child process) ────────────────────────────────────

async function _readViaPyodbc(connectionString, table, watermark = null) {
  const argsObj = {
    connection_string: connectionString,
    table,
    limit: ROW_LIMIT,
  };

  // CDC watermark filtering
  if (watermark?.column && watermark?.value !== undefined) {
    argsObj.where_column   = watermark.column;
    argsObj.where_operator = watermark.operator || ">";
    argsObj.where_value    = watermark.value;
    if (watermark.orderBy) argsObj.order_by = watermark.orderBy;
  }

  // Write args to a temp file (avoids passing secrets on the command line)
  const tmpDir  = os.tmpdir();
  const tmpFile = path.join(tmpDir, `pyodbc_args_${randomUUID()}.json`);
  try {
    await fs.writeFile(tmpFile, JSON.stringify(argsObj), "utf-8");

    const stdout = await _runPython(PYTHON_SCRIPT, [tmpFile]);
    const parsed = JSON.parse(stdout);

    if (!parsed.ok) {
      return { ok: false, error: parsed.error || "pyodbc connector returned an error" };
    }

    // Normalise column names to UPPERCASE for consistent comparison
    const columns = (parsed.columns || []).map(c => c.toUpperCase());
    const rows    = (parsed.rows    || []).map(r => _uppercaseKeys(r));

    return {
      ok:           true,
      source:       "database",
      rows,
      columns,
      count:        parsed.count ?? rows.length,
      label:        table,
      maxWatermark: parsed.max_watermark ?? null,
    };
  } catch (err) {
    return { ok: false, error: `pyodbc read failed for "${table}": ${err.message}` };
  } finally {
    fs.unlink(tmpFile).catch(() => {});
  }
}

function _runPython(scriptPath, args) {
  return new Promise((resolve, reject) => {
    const python = process.platform === "win32" ? "python" : "python3";
    const child  = spawn(python, [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", d => { stdout += d.toString(); });
    child.stderr.on("data", d => { stderr += d.toString(); });

    child.on("close", (code) => {
      if (code !== 0 && !stdout.includes('"ok"')) {
        reject(new Error(`Python process exited with code ${code}: ${stderr.slice(0, 500)}`));
      } else {
        resolve(stdout.trim());
      }
    });

    child.on("error", reject);

    // Safety timeout — 120 s
    setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("pyodbc connector timed out after 120 s"));
    }, 120_000);
  });
}

// ── Built-in warehouse connector path ─────────────────────────────────────────

async function _readViaWarehouseConnector(schema, table, dbType, watermark = null) {
  const safeSchema = (schema || "").replace(/[^A-Za-z0-9_.]/g, "");
  const safeTable  = (table  || "").replace(/[^A-Za-z0-9_.]/g, "");
  const fqn        = safeSchema ? `${safeSchema}.${safeTable}` : safeTable;

  // Build WHERE clause for CDC watermark
  let whereClause = "";
  if (watermark?.column && watermark?.value !== undefined) {
    const safeCol = watermark.column.replace(/[^A-Za-z0-9_]/g, "");
    const safeOp  = (watermark.operator || ">").replace(/[^><=!]/g, "");
    const val     = String(watermark.value).replace(/'/g, "''");
    whereClause   = `WHERE ${safeCol} ${safeOp} '${val}'`;
  }

  // Build ORDER BY clause for incremental ordering
  let orderClause = "";
  if (watermark?.orderBy) {
    const safeOrder = watermark.orderBy.replace(/[^A-Za-z0-9_, ]/g, "");
    orderClause = `ORDER BY ${safeOrder}`;
  }

  const sql = dbType === "mssql"
    ? `SELECT TOP ${ROW_LIMIT} * FROM ${fqn} ${whereClause} ${orderClause}`.trim()
    : `SELECT * FROM ${fqn} ${whereClause} ${orderClause} LIMIT ${ROW_LIMIT}`.trim();

  const runQuery = dbType === "mssql" ? mssqlQuery : snowflakeQuery;

  try {
    const result = await runQuery(sql);
    if (!result.ok) {
      return { ok: false, error: result.error || `Query failed on ${fqn}` };
    }

    const firstRow = result.rows?.[0] ?? {};
    const columns  = Object.keys(firstRow).map(c => c.toUpperCase());
    const rows     = (result.rows || []).map(r => _uppercaseKeys(r));

    // Compute max watermark value from result rows
    let maxWatermark = null;
    if (watermark?.column) {
      const col = watermark.column.toUpperCase();
      for (const row of rows) {
        if (row[col] !== undefined && row[col] !== null) {
          const v = String(row[col]);
          if (maxWatermark === null || v > maxWatermark) maxWatermark = v;
        }
      }
    }

    return {
      ok:           true,
      source:       "database",
      rows,
      columns,
      count:        rows.length,
      label:        fqn,
      maxWatermark,
    };
  } catch (err) {
    return { ok: false, error: `Warehouse query failed for "${fqn}": ${err.message}` };
  }
}

// ── ODBC connection string resolution ─────────────────────────────────────────

/**
 * Look up an ODBC connection string from environment variables.
 *
 * Naming convention:
 *   ODBC_<UPPERCASE_DB_NAME>_CONN  →  full ODBC connection string
 *   e.g.  ODBC_ORACLE_CONN=Driver={...};Server=...
 *         ODBC_SQL_SERVER_CONN=Driver={...};Server=...
 *
 * Also checks the generic ODBC_DEFAULT_CONN as a fallback.
 *
 * @param {string|null} srcDb  – source_database value from the mapping
 * @returns {string|null}
 */
function _resolveOdbcConnectionString(srcDb) {
  if (srcDb) {
    const envKey = `ODBC_${srcDb.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_CONN`;
    if (process.env[envKey]) return process.env[envKey];
  }
  // Fallback: explicit generic ODBC connection string
  if (process.env.ODBC_DEFAULT_CONN) return process.env.ODBC_DEFAULT_CONN;
  return null;
}

// ── DB type resolution ────────────────────────────────────────────────────────

function _resolveDbType(srcDb, defaultType) {
  if (!srcDb) return defaultType;
  const u = srcDb.toUpperCase();
  if (u.includes("MSSQL") || u.includes("SQLSERVER") || u.includes("SQL_SERVER")) return "mssql";
  if (u.includes("SNOWFLAKE")) return "snowflake";
  return defaultType;
}

// ── File parsing helpers ──────────────────────────────────────────────────────

function _parseCsv(text, delimiter = ",") {
  const lines   = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const headers = lines[0].split(delimiter).map(h => h.trim().replace(/^"|"$/g, "").toUpperCase());
  const rows    = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const values = _splitCsvLine(line, delimiter);
    const row    = {};
    headers.forEach((h, idx) => { row[h] = values[idx] ?? null; });
    rows.push(row);
  }

  return { rows, columns: headers };
}

function _splitCsvLine(line, delimiter) {
  const result  = [];
  let   current = "";
  let   inQuote = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuote = !inQuote;
    } else if (ch === delimiter && !inQuote) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function _parseJsonFile(text) {
  const trimmed = text.trim();

  let rawRows;
  if (trimmed.startsWith("[")) {
    // JSON array
    rawRows = JSON.parse(trimmed);
  } else if (trimmed.startsWith("{")) {
    // JSONL or single object
    rawRows = trimmed.split("\n")
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => JSON.parse(l));
  } else {
    return { rows: [], columns: [] };
  }

  if (!rawRows.length) return { rows: [], columns: [] };

  const columns = Object.keys(rawRows[0]).map(k => k.toUpperCase());
  const rows    = rawRows.map(r => _uppercaseKeys(r));
  return { rows, columns };
}

async function _parseExcel(buf) {
  // Lazy-load xlsx — optional dependency; fails gracefully if not installed
  let XLSX;
  try {
    XLSX = (await import("xlsx")).default;
  } catch {
    throw new Error(
      "xlsx package is not installed. Run: npm install xlsx  in the backend directory"
    );
  }

  const wb   = XLSX.read(buf, { type: "buffer" });
  const ws   = wb.Sheets[wb.SheetNames[0]];
  const data = XLSX.utils.sheet_to_json(ws, { defval: null });

  if (!data.length) return { rows: [], columns: [] };

  const columns = Object.keys(data[0]).map(k => k.toUpperCase());
  const rows    = data.map(r => _uppercaseKeys(r));
  return { rows, columns };
}

// ── Utility ───────────────────────────────────────────────────────────────────

function _uppercaseKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k.toUpperCase()] = v;
  }
  return out;
}
