/**
 * Python / PySpark ETL Parser
 *
 * Deterministic extraction of source and target tables from PySpark,
 * pandas, and generic Python ETL scripts.  Looks for common read/write
 * patterns and embedded SQL strings.
 */

import path from "path";
import { parseSql } from "./sql-parser.js";

// ── Pattern sets ──────────────────────────────────────────────────────────────

const SOURCE_PATTERNS = [
  // PySpark
  /spark\s*\.\s*read\s*\.\s*table\s*\(\s*["'`]([\w.]+)["'`]\s*\)/gi,
  /spark\s*\.\s*read\s*\.\s*format\s*\([^)]+\)\s*(?:\.\s*\w+\([^)]*\)\s*)*\.\s*load\s*\(\s*["'`]([\w./\\-]+)["'`]/gi,
  /\.\s*jdbc\s*\([^,]+,\s*["'`]([\w.]+)["'`]/gi,
  /\.\s*read\s*\.\s*(?:csv|parquet|json|orc|avro)\s*\(\s*["'`]([\w./\\-]+)["'`]/gi,
  // Common read functions
  /(?:read_table|read_from|load_table)\s*\(\s*["'`]([\w.]+)["'`]/gi,
  /FROM\s+([\w.]+)\s*(?:WHERE|JOIN|GROUP|ORDER|LIMIT|$)/gi,
];

const TARGET_PATTERNS = [
  // PySpark write
  /\.\s*write\s*(?:\.\s*\w+\([^)]*\)\s*)*\.\s*saveAsTable\s*\(\s*["'`]([\w.]+)["'`]/gi,
  /\.\s*write\s*(?:\.\s*\w+\([^)]*\)\s*)*\.\s*insertInto\s*\(\s*["'`]([\w.]+)["'`]/gi,
  /\.\s*write\s*\.\s*jdbc\s*\([^,]+,\s*["'`]([\w.]+)["'`]/gi,
  // Common write patterns
  /(?:write_table|write_to|save_table)\s*\(\s*["'`]([\w.]+)["'`]/gi,
];

// ── Utilities ─────────────────────────────────────────────────────────────────

function splitFullName(name) {
  const parts = name.split(".");
  if (parts.length === 3) return { database: parts[0], schema: parts[1], table: parts[2] };
  if (parts.length === 2) return { database: null, schema: parts[0], table: parts[1] };
  return { database: null, schema: null, table: parts[0] };
}

function extractEmbeddedSql(content) {
  // Capture multi-line and single-line SQL strings from spark.sql(...) or similar
  const sqlStrings = [];
  const patterns = [
    /spark\s*\.\s*sql\s*\(\s*(?:f?)"""([\s\S]+?)"""\s*\)/gi,
    /spark\s*\.\s*sql\s*\(\s*(?:f?)'''([\s\S]+?)'''\s*\)/gi,
    /spark\s*\.\s*sql\s*\(\s*["']([\s\S]+?)["']\s*\)/gi,
    /execute\s*\(\s*"""([\s\S]+?)"""\s*\)/gi,
    /execute\s*\(\s*["']([\s\S]+?)["']\s*\)/gi,
  ];
  for (const rx of patterns) {
    let m;
    while ((m = rx.exec(content)) !== null) sqlStrings.push(m[1]);
  }
  return sqlStrings;
}

// ── Main parser ───────────────────────────────────────────────────────────────

export function parsePython(content, fileName) {
  const results = [];
  const isScript = /\.(py)$/i.test(fileName);
  const isSpark  = /spark|pyspark/i.test(content);

  const base = {
    targetTable:     null,
    targetSchema:    null,
    targetDatabase:  null,
    sourceTables:    [],
    columnMappings:  [],
    joinConditions:  [],
    lookupTables:    [],
    filters:         null,
    businessRules:   null,
    transformationType: isSpark ? "spark" : "python",
    windowFunctions: [],
    aggregations:    [],
  };

  // ── Detect source tables ──
  for (const rx of SOURCE_PATTERNS) {
    let m;
    while ((m = rx.exec(content)) !== null) {
      const raw = m[1].replace(/['"` ]/g, "");
      if (raw.length < 3 || raw.includes("/") || raw.includes("\\")) continue;
      const parts = splitFullName(raw);
      if (!base.sourceTables.find((s) => s.table === parts.table)) {
        base.sourceTables.push({ ...parts, alias: null });
      }
    }
  }

  // ── Detect target table ──
  for (const rx of TARGET_PATTERNS) {
    let m;
    while ((m = rx.exec(content)) !== null) {
      const raw = m[1].replace(/['"` ]/g, "");
      const parts = splitFullName(raw);
      base.targetTable    = parts.table;
      base.targetSchema   = parts.schema;
      base.targetDatabase = parts.database;
      break;
    }
    if (base.targetTable) break;
  }

  // ── Extract and parse embedded SQL ──
  const embeddedSqls = extractEmbeddedSql(content);
  for (const sql of embeddedSqls) {
    const sqlResults = parseSql(sql, fileName);
    for (const sr of sqlResults) {
      if (sr.targetTable) results.push({ ...base, ...sr });
    }
  }

  // If embedded SQL produced results, use them; otherwise use the direct parse
  if (results.length) return results;

  // Fall back to the direct detection result
  if (base.targetTable || base.sourceTables.length) {
    if (!base.targetTable) {
      base.targetTable = path.basename(fileName, path.extname(fileName));
    }
    return [base];
  }

  return [];
}
