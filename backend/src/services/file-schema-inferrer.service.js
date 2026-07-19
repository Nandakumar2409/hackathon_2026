/**
 * File Schema Inferrer Service
 *
 * Parses a raw file Buffer and infers SQL column types by sampling up to
 * SAMPLE_ROWS data rows and applying pattern matching.
 *
 * Supported formats:
 *   CSV / TSV   – manual tokeniser (handles quoted fields)
 *   Excel       – uses the xlsx package (already in dependencies)
 *   JSON        – first SAMPLE_ROWS array elements
 *   JSONL       – first SAMPLE_ROWS lines parsed as individual JSON objects
 *   Parquet     – dynamic import of hyparquet (optional); returns raw schema
 *                 types without sampling. Falls back to empty array if hyparquet
 *                 is not installed.
 *
 * Return value: Array<{ column_name: string, inferred_type: string }>
 * column_name is always returned UPPER CASE so callers can compare without
 * needing to normalise case.
 */

import * as XLSX from "xlsx";

const SAMPLE_ROWS = 200;

// ── Public entry point ────────────────────────────────────────────────────────

/**
 * Infer the SQL schema from a raw file buffer.
 *
 * @param {string} filename   – used to determine the file format
 * @param {Buffer} buffer     – raw file bytes
 * @returns {Promise<Array<{ column_name: string, inferred_type: string }>>}
 */
export async function inferSchemaFromBuffer(filename, buffer) {
  const ext = (filename.split(".").pop() || "").toLowerCase();

  if (ext === "parquet")           return _inferFromParquet(buffer);
  if (ext === "xlsx" || ext === "xls") return _inferFromExcel(buffer);
  if (ext === "tsv")               return _inferFromDelimited(buffer.toString("utf8"), "\t");
  if (ext === "csv")               return _inferFromDelimited(buffer.toString("utf8"), ",");
  if (ext === "jsonl")             return _inferFromJSONL(buffer.toString("utf8"));
  if (ext === "json")              return _inferFromJSON(buffer.toString("utf8"));

  // Unknown extension — attempt CSV as a best-effort fallback
  return _inferFromDelimited(buffer.toString("utf8"), ",");
}

// ── CSV / TSV ─────────────────────────────────────────────────────────────────

function _inferFromDelimited(text, delimiter) {
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return [];

  const headers  = _parseDelimitedLine(lines[0], delimiter);
  const dataRows = lines.slice(1, SAMPLE_ROWS + 1).map(l => _parseDelimitedLine(l, delimiter));

  return headers
    .map((col, idx) => {
      const colName = String(col || "").trim().toUpperCase();
      if (!colName) return null;
      const values = dataRows
        .map(row => row[idx])
        .filter(v => v !== undefined && v !== null && v !== "");
      return { column_name: colName, inferred_type: inferSqlType(values) };
    })
    .filter(Boolean);
}

function _parseDelimitedLine(line, delimiter) {
  const result   = [];
  let   current  = "";
  let   inQuotes = false;

  for (const ch of line) {
    if (ch === '"')                 { inQuotes = !inQuotes; continue; }
    if (ch === delimiter && !inQuotes) { result.push(current.trim()); current = ""; continue; }
    current += ch;
  }
  result.push(current.trim());
  return result;
}

// ── Excel ─────────────────────────────────────────────────────────────────────

function _inferFromExcel(buffer) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: "buffer", cellDates: false });
  } catch (err) {
    console.warn("[file-schema-inferrer] Excel parse failed:", err.message);
    return [];
  }

  const sheetName = wb.SheetNames[0];
  const ws        = wb.Sheets[sheetName];
  const rows      = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });

  if (rows.length < 2) return [];

  const headers  = rows[0];
  const dataRows = rows.slice(1, SAMPLE_ROWS + 1);

  return headers
    .map((col, idx) => {
      const colName = String(col || "").trim().toUpperCase();
      if (!colName) return null;
      const values = dataRows
        .map(row => row[idx])
        .filter(v => v !== null && v !== undefined && v !== "");
      return { column_name: colName, inferred_type: inferSqlType(values) };
    })
    .filter(Boolean);
}

// ── JSON ──────────────────────────────────────────────────────────────────────

function _inferFromJSON(text) {
  let data;
  try { data = JSON.parse(text); }
  catch { return []; }

  if (!Array.isArray(data)) data = [data];
  return _inferFromObjects(data.slice(0, SAMPLE_ROWS));
}

function _inferFromJSONL(text) {
  const objects = text
    .split(/\r?\n/)
    .filter(l => l.trim())
    .slice(0, SAMPLE_ROWS)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
  return _inferFromObjects(objects);
}

function _inferFromObjects(objects) {
  if (!objects.length) return [];
  const keys = [...new Set(objects.flatMap(o => Object.keys(o)))];
  return keys.map(key => ({
    column_name:   key.trim().toUpperCase(),
    inferred_type: inferSqlType(objects.map(o => o[key]).filter(v => v != null)),
  }));
}

// ── Parquet ───────────────────────────────────────────────────────────────────

async function _inferFromParquet(buffer) {
  try {
    // hyparquet is an optional peer dependency: npm install hyparquet
    const { parquetMetadata, parquetSchema } = await import("hyparquet");
    const ab   = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    const meta = parquetMetadata(ab);
    const sch  = parquetSchema(meta);
    return (sch.children || []).map(field => ({
      column_name:   (field.name || "").toUpperCase(),
      inferred_type: _parquetTypeToSql(field.type),
    }));
  } catch (err) {
    if (err.code === "ERR_MODULE_NOT_FOUND" || err.message?.includes("Cannot find")) {
      console.warn("[file-schema-inferrer] Parquet support requires: npm install hyparquet");
    } else {
      console.warn("[file-schema-inferrer] Parquet parse failed:", err.message);
    }
    return [];
  }
}

const PARQUET_TYPE_MAP = {
  INT32:                "NUMBER(10,0)",
  INT64:                "NUMBER(19,0)",
  INT96:                "TIMESTAMP_NTZ",
  FLOAT:                "FLOAT",
  DOUBLE:               "FLOAT",
  BOOLEAN:              "BOOLEAN",
  BYTE_ARRAY:           "VARCHAR(4000)",
  FIXED_LEN_BYTE_ARRAY: "VARCHAR(4000)",
};

function _parquetTypeToSql(type) {
  return PARQUET_TYPE_MAP[String(type || "").toUpperCase()] || "VARCHAR(4000)";
}

// ── Core type inference (exported for testing) ────────────────────────────────

/**
 * Given an array of sample values, return the most specific SQL type that fits.
 *
 * @param {any[]} values  – raw values (mixed types from JSON or strings from CSV)
 * @returns {string}      – SQL type string e.g. "NUMBER(38,0)", "DATE", "VARCHAR(255)"
 */
export function inferSqlType(values) {
  const strs = values.map(v => String(v).trim()).filter(s => s !== "");
  if (!strs.length) return "VARCHAR(100)";

  const lower = strs.map(s => s.toLowerCase());

  // Boolean
  if (lower.every(s => ["true", "false", "0", "1", "yes", "no", "y", "n"].includes(s))) {
    return "BOOLEAN";
  }

  // Integer (up to 18 digits to stay within NUMBER(38,0) safely)
  if (strs.every(s => /^-?\d{1,18}$/.test(s))) {
    return "NUMBER(38,0)";
  }

  // Decimal / fixed-point
  if (strs.every(s => /^-?\d+(\.\d+)?$/.test(s))) {
    const maxScale = Math.max(...strs.map(s => (s.split(".")[1] || "").length));
    return `NUMBER(38,${maxScale})`;
  }

  // ISO date: YYYY-MM-DD or MM/DD/YYYY or DD-MM-YYYY (no time component)
  if (strs.every(s => /^\d{1,4}[\/\-]\d{1,2}[\/\-]\d{1,4}$/.test(s))) {
    return "DATE";
  }

  // Timestamp: starts with YYYY-MM-DD followed by T or space and time
  if (strs.every(s => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s))) {
    return "TIMESTAMP_NTZ";
  }

  // Default: VARCHAR sized to observed maximum length (rounded to common breakpoints)
  const maxLen = Math.max(...strs.map(s => s.length));
  return `VARCHAR(${_roundVarcharLength(maxLen)})`;
}

function _roundVarcharLength(len) {
  if (len <= 50)    return 50;
  if (len <= 100)   return 100;
  if (len <= 255)   return 255;
  if (len <= 500)   return 500;
  if (len <= 1000)  return 1000;
  if (len <= 4000)  return 4000;
  return 16777216;  // Snowflake VARCHAR max
}
