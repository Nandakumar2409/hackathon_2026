/**
 * CDC / Incremental Load Verification Service
 * ─────────────────────────────────────────────
 * Verifies that incremental (CDC) records have been correctly loaded from
 * source into the target table.
 *
 * Pipeline:
 *  1. Look up transformation mappings for the target table in GitHub.
 *     - Prefer mappings whose transformation_type is 'incremental' or 'cdc'.
 *     - Fall back to any available mapping for that target table.
 *  2. Detect the watermark column:
 *       a. Scan the mapping's filters / business_rules text for timestamp/date column hints.
 *       b. Scan column_transformations for columns whose name contains
 *          UPDATED_AT / MODIFIED_AT / CDC_TS / LSN / CHANGE_DATE / etc.
 *       c. Fall back to environment variable CDC_WATERMARK_COLUMN.
 *       d. Fall back to querying INFORMATION_SCHEMA for the first TIMESTAMP/DATE column.
 *  3. Determine the watermark value (the "last loaded" boundary):
 *       a. Query MAX(watermark_column) from the TARGET table — this is what has
 *          already been loaded.
 *       b. If no rows in target → watermark is NULL (full load comparison).
 *  4. Read INCREMENTAL SOURCE records — rows WHERE watermark_column > target_max.
 *       Source can be: file (all rows fetched, then filtered in memory)
 *                   or database (SQL WHERE clause pushed down).
 *  5. Read INCREMENTAL TARGET records — rows WHERE watermark_column > previous_max
 *       (i.e. what has arrived in the target since the last known state).
 *       For a fresh run we read all target rows > the previous watermark snapshot.
 *  6. Perform three checks:
 *       A. MISSING  — source incremental rows NOT in target (by composite key)
 *       B. EXTRA    — target rows not present in source incremental batch (phantom rows)
 *       C. CHANGED  — rows present in both but with column value differences
 *  7. Return a structured markdown report.
 *
 * Watermark strategy supported:
 *   - TIMESTAMP / DATETIME column (e.g. UPDATED_AT, MODIFIED_DATE, CDC_TIMESTAMP)
 *   - LSN (Log Sequence Number) — treated as an ordered string/integer
 *   - Surrogate sequence (integer ID column — rows with id > last_loaded_id)
 *
 * Returns:
 *   { ok: true,  answer: "## CDC Verification — TABLE — ✅ PASSED\n..." }
 *   { ok: true,  fallbackToLlm: true, answer: "reason" }
 *   { ok: false, answer: "error message" }
 */

import * as githubRepo from "../repositories/github.repository.js";
import { readSourceRecords } from "./source-reader.service.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }     from "./mssql.service.js";
import * as activityLog from "./activity-log.service.js";
import { config } from "../config/env.js";

// ── Constants ─────────────────────────────────────────────────────────────────

const ROW_LIMIT       = 100_000;
const SAMPLE_SIZE     = 25;       // max rows shown in each diff section
const CHANGED_COLS    = 10;       // max columns shown per changed-row comparison

// Well-known watermark column name patterns (highest priority first)
const WATERMARK_PATTERNS = [
  /^(CDC_TIMESTAMP|CDC_TS|LSN|LOG_SEQUENCE|CHANGE_TIMESTAMP)$/i,
  /^(UPDATED_AT|UPDATE_DATE|UPDATE_TIMESTAMP|LAST_UPDATED|LAST_UPDATE_DT)$/i,
  /^(MODIFIED_AT|MODIFIED_DATE|MODIFIED_TIMESTAMP|LAST_MODIFIED)$/i,
  /^(INSERT_DATE|INSERTED_AT|CREATED_AT|CREATE_DATE|CREATED_DATE)$/i,
  /^(LOAD_DATE|LOAD_TIMESTAMP|ETL_DATE|ETL_TIMESTAMP|BATCH_DATE)$/i,
  /^(EFFECTIVE_DATE|RECORD_DATE|EVENT_DATE|TRANSACTION_DATE)$/i,
  /^(ROW_UPDATED|ROW_MODIFIED|ROW_INSERT_DATE)$/i,
];

// CDC-specific transformation types in mapping metadata
const INCREMENTAL_TYPES = new Set(["incremental", "cdc", "merge", "update", "insert"]);

// ── Public entry point ────────────────────────────────────────────────────────

/**
 * Run CDC / Incremental Load Verification for a target table.
 *
 * @param {object} tableRow  – resolved table row from metadata
 * @param {string} dbType    – "snowflake" | "mssql"
 * @returns {Promise<{ ok, answer, fallbackToLlm? }>}
 */
export async function runCdcVerification(tableRow, dbType = "snowflake") {
  const targetTable = (tableRow.table_name || "").toUpperCase();
  activityLog.log("db", `[CDC] Starting CDC/Incremental verification for: ${targetTable}`);

  // ── Step 1: Find transformation mappings ─────────────────────────────────
  let allMappings = await githubRepo.findMappingsByTargetTable(targetTable);

  if (!allMappings.length && targetTable.length > 4) {
    // Try partial match
    allMappings = await githubRepo.findMappingsByTargetTable(targetTable.slice(0, -2));
  }

  if (!allMappings.length) {
    activityLog.log("db", `[CDC] No mappings found for ${targetTable} — fallback to LLM`);
    return {
      ok:            true,
      fallbackToLlm: true,
      answer: `No transformation mapping found for \`${targetTable}\`. ` +
              `Please ensure the GitHub repository has been scanned ` +
              `(Settings → GitHub Repositories → Scan).`,
    };
  }

  // ── Step 2: Pick the best mapping (prefer incremental/CDC types) ──────────
  const authMapping = _pickCdcMapping(allMappings);
  activityLog.log("db", `[CDC] Using mapping: ${authMapping.file_path || authMapping.file_name} ` +
    `(type: ${authMapping.transformation_type || "unknown"})`);

  // ── Step 3: Load column-level mappings ────────────────────────────────────
  const columnMappings = await githubRepo.getColumnsByMappingId(authMapping.id);

  // ── Step 4: Resolve the watermark column ─────────────────────────────────
  const watermarkCol = await _resolveWatermarkColumn(
    authMapping, columnMappings, tableRow, dbType
  );

  if (!watermarkCol) {
    activityLog.log("db", `[CDC] Cannot resolve watermark column for ${targetTable} — fallback to LLM`);
    return {
      ok:            true,
      fallbackToLlm: true,
      answer: `Could not identify a watermark/timestamp column for \`${targetTable}\`. ` +
              `Set the \`CDC_WATERMARK_COLUMN\` environment variable to specify the column explicitly, ` +
              `or ensure the mapping document includes a timestamp/date column.`,
    };
  }

  activityLog.log("db", `[CDC] Watermark column resolved: ${watermarkCol}`);

  // ── Step 5: Get current target MAX watermark ──────────────────────────────
  const targetMax = await _getTargetMaxWatermark(tableRow, watermarkCol, dbType);
  activityLog.log("db", `[CDC] Target MAX(${watermarkCol}) = ${targetMax ?? "NULL (empty table)"}`);

  // ── Step 6: Read incremental SOURCE records (> targetMax) ─────────────────
  activityLog.log("db", `[CDC] Reading incremental source records WHERE ${watermarkCol} > ${targetMax ?? "NULL"}`);

  // Apply optional lookback window (subtract N minutes from watermark for safety overlap)
  let effectiveWatermark = targetMax;
  const lookbackMins = config.cdc?.lookbackMinutes || 0;
  if (effectiveWatermark && lookbackMins > 0) {
    try {
      const dt = new Date(effectiveWatermark);
      dt.setMinutes(dt.getMinutes() - lookbackMins);
      effectiveWatermark = dt.toISOString();
      activityLog.log("db", `[CDC] Lookback applied (${lookbackMins} min): adjusted watermark = ${effectiveWatermark}`);
    } catch {
      // Not a parseable date — keep original value
    }
  }

  const watermarkFilter = effectiveWatermark
    ? {
        column:   watermarkCol,
        operator: config.cdc?.watermarkOperator || ">",
        value:    effectiveWatermark,
        orderBy:  `${watermarkCol} ASC`,
      }
    : null;  // null = read all rows (target is empty, full comparison)

  const sourceResult = await readSourceRecords(authMapping, dbType, watermarkFilter);

  if (!sourceResult.ok) {
    return {
      ok:    false,
      answer: `**CDC Verification — Source Read Failed**\n\n` +
              `> ${sourceResult.error}\n\n` +
              `**Source:** \`${authMapping.source_table || authMapping.source_database || "unknown"}\`\n` +
              `**Target:** \`${targetTable}\``,
    };
  }

  // For file sources: filter in memory using watermark column
  let sourceRows = sourceResult.rows;
  if (sourceResult.source === "file" && targetMax && watermarkCol) {
    sourceRows = _filterRowsByWatermark(sourceRows, watermarkCol, ">", targetMax);
  }

  activityLog.log("db", `[CDC] Incremental source rows: ${sourceRows.length}`);

  // ── Step 7: Read incremental TARGET records (> previous max baseline) ──────
  // We read target rows that arrived after targetMax to compare with source batch
  // If targetMax is null, we read all target rows
  activityLog.log("db", `[CDC] Reading incremental target records`);
  const targetResult = await _readIncrementalTargetRecords(tableRow, watermarkCol, targetMax, dbType);

  if (!targetResult.ok) {
    return {
      ok:    false,
      answer: `**CDC Verification — Target Read Failed**\n\n> ${targetResult.error}`,
    };
  }

  activityLog.log("db", `[CDC] Incremental target rows: ${targetResult.count}`);

  // ── Step 8: Resolve key columns for row matching ──────────────────────────
  const keyColumns = _resolveKeyColumns(columnMappings, sourceResult.columns, targetResult.columns);
  activityLog.log("db", `[CDC] Key columns: ${keyColumns.join(", ")}`);

  // ── Step 9: Compute diff ──────────────────────────────────────────────────
  const diff = _computeCdcDiff(sourceRows, targetResult.rows, keyColumns, columnMappings);

  // ── Step 10: Build report ─────────────────────────────────────────────────
  const answer = _buildCdcReport({
    targetTable,
    authMapping,
    watermarkCol,
    targetMax,
    sourceLabel:   sourceResult.label,
    sourceType:    sourceResult.source,
    sourceCount:   sourceRows.length,
    targetCount:   targetResult.count,
    keyColumns,
    diff,
    maxWatermarkInSource: sourceResult.maxWatermark ?? null,
  });

  return { ok: true, answer };
}

// ── Watermark column resolution ───────────────────────────────────────────────

async function _resolveWatermarkColumn(mapping, columnMappings, tableRow, dbType) {
  // 1. Explicit env var override
  if (process.env.CDC_WATERMARK_COLUMN) {
    return process.env.CDC_WATERMARK_COLUMN.toUpperCase().trim();
  }

  // 2. Scan filters / business_rules text in the mapping for column name hints
  const mappingText = [mapping.filters, mapping.business_rules, mapping.join_conditions]
    .filter(Boolean).join(" ").toUpperCase();

  for (const pattern of WATERMARK_PATTERNS) {
    const match = mappingText.match(new RegExp(`\\b(${pattern.source.slice(1, -2)})\\b`, "i"));
    if (match) return match[1].toUpperCase();
  }

  // 3. Scan column transformation names from the GitHub mapping
  for (const col of columnMappings) {
    const name = (col.target_column || col.source_column || "").toUpperCase();
    if (WATERMARK_PATTERNS.some(p => p.test(name))) return name;
  }

  // 4. Query actual target table columns from INFORMATION_SCHEMA
  const candidates = await _queryWatermarkCandidates(tableRow, dbType);
  if (candidates.length) return candidates[0];

  return null;
}

async function _queryWatermarkCandidates(tableRow, dbType) {
  const schema = (tableRow.schema_name || "").replace(/[^A-Za-z0-9_.]/g, "");
  const table  = (tableRow.table_name  || "").replace(/[^A-Za-z0-9_.]/g, "");
  const schFilter = schema ? `AND TABLE_SCHEMA = '${schema}'` : "";

  // Query INFORMATION_SCHEMA for timestamp/date columns
  const sql = `
    SELECT COLUMN_NAME, DATA_TYPE, ORDINAL_POSITION
    FROM   INFORMATION_SCHEMA.COLUMNS
    WHERE  TABLE_NAME = '${table}'
      ${schFilter}
      AND   UPPER(DATA_TYPE) IN (
              'TIMESTAMP','TIMESTAMP_NTZ','TIMESTAMP_TZ','TIMESTAMP_LTZ',
              'DATETIME','DATETIME2','SMALLDATETIME',
              'DATE','DATETIMEOFFSET'
            )
    ORDER BY ORDINAL_POSITION`;

  try {
    const runQuery = dbType === "mssql" ? mssqlQuery : snowflakeQuery;
    const result   = await runQuery(sql);
    if (!result.ok || !result.rows?.length) return [];

    const cols = result.rows.map(r =>
      (r.column_name || r.COLUMN_NAME || "").toUpperCase()
    );

    // Score by watermark pattern priority
    for (const pattern of WATERMARK_PATTERNS) {
      const match = cols.find(c => pattern.test(c));
      if (match) return [match];
    }

    // Return first timestamp column found (lowest ordinal position)
    return cols.slice(0, 1);
  } catch {
    return [];
  }
}

// ── Target MAX watermark ──────────────────────────────────────────────────────

async function _getTargetMaxWatermark(tableRow, watermarkCol, dbType) {
  const schema = (tableRow.schema_name || "").replace(/[^A-Za-z0-9_.]/g, "");
  const table  = (tableRow.table_name  || "").replace(/[^A-Za-z0-9_.]/g, "");
  const fqn    = schema ? `${schema}.${table}` : table;
  const safeCol = watermarkCol.replace(/[^A-Za-z0-9_]/g, "");

  const sql = `SELECT MAX(${safeCol}) AS MAX_WATERMARK FROM ${fqn}`;

  try {
    const runQuery = dbType === "mssql" ? mssqlQuery : snowflakeQuery;
    const result   = await runQuery(sql);
    if (!result.ok || !result.rows?.length) return null;

    const row = result.rows[0];
    const val = row.MAX_WATERMARK ?? row.max_watermark ?? null;
    if (val === null || val === undefined) return null;

    // Normalise to ISO string for timestamp comparison
    if (val instanceof Date || (typeof val === "object" && val?.toISOString)) {
      return val.toISOString ? val.toISOString() : String(val);
    }
    return String(val);
  } catch {
    return null;
  }
}

// ── Incremental target record reader ─────────────────────────────────────────

async function _readIncrementalTargetRecords(tableRow, watermarkCol, targetMax, dbType) {
  const schema  = (tableRow.schema_name || "").replace(/[^A-Za-z0-9_.]/g, "");
  const table   = (tableRow.table_name  || "").replace(/[^A-Za-z0-9_.]/g, "");
  const fqn     = schema ? `${schema}.${table}` : table;
  const safeCol = watermarkCol.replace(/[^A-Za-z0-9_]/g, "");

  let sql;
  if (targetMax) {
    const safeVal = String(targetMax).replace(/'/g, "''");
    sql = dbType === "mssql"
      ? `SELECT TOP ${ROW_LIMIT} * FROM ${fqn} WHERE ${safeCol} > '${safeVal}' ORDER BY ${safeCol} ASC`
      : `SELECT * FROM ${fqn} WHERE ${safeCol} > '${safeVal}' ORDER BY ${safeCol} ASC LIMIT ${ROW_LIMIT}`;
  } else {
    // No watermark — target was empty, read everything
    sql = dbType === "mssql"
      ? `SELECT TOP ${ROW_LIMIT} * FROM ${fqn} ORDER BY ${safeCol} ASC`
      : `SELECT * FROM ${fqn} ORDER BY ${safeCol} ASC LIMIT ${ROW_LIMIT}`;
  }

  // Check for ODBC override
  const odbcConn = process.env.ODBC_TARGET_CONN || process.env.ODBC_DEFAULT_CONN;
  if (odbcConn) {
    // Use pyodbc via source-reader for target as well
    const { readSourceRecords } = await import("./source-reader.service.js");
    const syntheticMapping = {
      source_database: null,
      source_schema:   schema,
      source_table:    table,
      repository_id:   null,
    };
    const watermark = targetMax
      ? { column: safeCol, operator: ">", value: targetMax, orderBy: `${safeCol} ASC` }
      : null;
    return readSourceRecords(syntheticMapping, dbType, watermark);
  }

  const runQuery = dbType === "mssql" ? mssqlQuery : snowflakeQuery;
  try {
    const result = await runQuery(sql);
    if (!result.ok) return { ok: false, error: result.error || `Target query failed on ${fqn}` };

    const firstRow = result.rows?.[0] ?? {};
    const columns  = Object.keys(firstRow).map(c => c.toUpperCase());
    const rows     = (result.rows || []).map(r => _uppercaseKeys(r));
    return { ok: true, rows, columns, count: rows.length, label: fqn };
  } catch (err) {
    return { ok: false, error: `Target query failed for "${fqn}": ${err.message}` };
  }
}

// ── In-memory watermark filter (for file sources) ─────────────────────────────

function _filterRowsByWatermark(rows, column, operator, value) {
  const col = column.toUpperCase();
  return rows.filter(row => {
    const rowVal = row[col];
    if (rowVal === undefined || rowVal === null) return false;
    const rv = String(rowVal);
    const wv = String(value);
    switch (operator) {
      case ">":  return rv > wv;
      case ">=": return rv >= wv;
      case "=":  return rv === wv;
      case "<":  return rv < wv;
      case "<=": return rv <= wv;
      default:   return rv > wv;
    }
  });
}

// ── CDC diff engine ───────────────────────────────────────────────────────────

/**
 * Three-way CDC diff:
 *   MISSING  — in source batch but not in target
 *   EXTRA    — in target but not in source batch (phantom rows)
 *   CHANGED  — in both but column values differ
 *
 * @returns {{ missing, extra, changed, matched }}
 */
function _computeCdcDiff(sourceRows, targetRows, keyColumns, columnMappings) {
  // Build lookup maps keyed by composite key
  const targetMap = new Map();
  for (const row of targetRows) {
    targetMap.set(_makeKey(row, keyColumns), row);
  }
  const sourceMap = new Map();
  for (const row of sourceRows) {
    sourceMap.set(_makeKey(row, keyColumns), row);
  }

  // Determine which data columns to compare (exclude watermark/audit cols)
  const compareColumns = _resolveCompareColumns(columnMappings, sourceRows, targetRows);

  const missing = [];
  const changed = [];

  for (const [key, srcRow] of sourceMap) {
    const tgtRow = targetMap.get(key);
    if (!tgtRow) {
      missing.push(srcRow);
      continue;
    }
    // Check for column value differences
    const diffs = _diffRow(srcRow, tgtRow, compareColumns);
    if (diffs.length) {
      changed.push({ key, sourceRow: srcRow, targetRow: tgtRow, diffs });
    }
  }

  const extra = [];
  for (const [key, tgtRow] of targetMap) {
    if (!sourceMap.has(key)) extra.push(tgtRow);
  }

  const matched = sourceRows.length - missing.length - changed.length;

  return { missing, extra, changed, matched };
}

function _makeKey(row, keyColumns) {
  return keyColumns
    .map(k => String(row[k] ?? "").toLowerCase().trim())
    .join("|");
}

function _diffRow(srcRow, tgtRow, compareColumns) {
  const diffs = [];
  for (const col of compareColumns) {
    const sv = String(srcRow[col] ?? "").trim();
    const tv = String(tgtRow[col] ?? "").trim();
    if (sv !== tv) diffs.push({ column: col, source: sv, target: tv });
  }
  return diffs;
}

function _resolveCompareColumns(columnMappings, sourceRows, targetRows) {
  // Use target columns from the mapping (exclude derived/calculated-only cols)
  if (columnMappings.length) {
    const directMapped = columnMappings
      .filter(c => c.target_column && c.source_column && !c.is_derived && !c.is_calculated)
      .map(c => c.target_column.toUpperCase());
    if (directMapped.length) return directMapped;
  }

  // Fallback: intersection of source and target column names
  const srcCols = new Set(Object.keys(sourceRows[0] || {}).map(c => c.toUpperCase()));
  const tgtCols = new Set(Object.keys(targetRows[0] || {}).map(c => c.toUpperCase()));
  return [...srcCols].filter(c => tgtCols.has(c));
}

// ── Key column resolution ─────────────────────────────────────────────────────

function _resolveKeyColumns(columnMappings, sourceColumns, targetColumns) {
  const srcSet = new Set((sourceColumns || []).map(c => c.toUpperCase()));
  const tgtSet = new Set((targetColumns || []).map(c => c.toUpperCase()));

  if (columnMappings.length) {
    const mappedKeys = columnMappings
      .filter(c => c.source_column && c.target_column)
      .map(c => c.target_column.toUpperCase())
      .filter(c => srcSet.has(c) && tgtSet.has(c));
    if (mappedKeys.length) return mappedKeys;
  }

  const common = [...srcSet].filter(c => tgtSet.has(c));
  if (common.length) return common;

  return [...tgtSet];
}

// ── Authoritative mapping selection (prefer incremental types) ────────────────

function _pickCdcMapping(all) {
  // Prefer incremental / cdc / merge transformation types
  const incremental = all.filter(m =>
    INCREMENTAL_TYPES.has((m.transformation_type || "").toLowerCase())
  );
  const pool = incremental.length ? incremental : all;

  // Among those, prefer Excel (formal spec)
  const excel = pool.filter(m => m.file_type === "excel");
  const candidates = excel.length ? excel : pool;

  // Latest commit date wins
  return [...candidates].sort((a, b) => {
    const ta = new Date(a.last_commit_date || 0).getTime();
    const tb = new Date(b.last_commit_date || 0).getTime();
    return tb - ta;
  })[0];
}

// ── Report formatter ──────────────────────────────────────────────────────────

function _buildCdcReport({
  targetTable, authMapping, watermarkCol, targetMax,
  sourceLabel, sourceType, sourceCount, targetCount,
  keyColumns, diff, maxWatermarkInSource,
}) {
  const { missing, extra, changed, matched } = diff;
  const hasIssues = missing.length > 0 || extra.length > 0 || changed.length > 0;
  const overall   = hasIssues ? "❌ FAILED" : "✅ PASSED";

  const commitDate = authMapping.last_commit_date
    ? String(authMapping.last_commit_date).slice(0, 10)
    : "unknown";

  const lines = [
    `### CDC / Incremental Load Verification — \`${targetTable}\` — ${overall}`,
    "",
    `**Mapping file:** \`${authMapping.file_name || authMapping.file_path}\`` +
    (authMapping.repo_name ? `  |  **Repo:** ${authMapping.repo_name}` : "") +
    `  |  **Last commit:** ${commitDate}` +
    (authMapping.transformation_type ? `  |  **Type:** ${authMapping.transformation_type}` : ""),
    "",
    `**Watermark column:** \`${watermarkCol}\``,
    `**Target MAX watermark (already loaded):** \`${targetMax ?? "NULL — table is empty"}\``,
    `**Source MAX watermark (in this batch):** \`${maxWatermarkInSource ?? "N/A"}\``,
    "",
    `**Source:** \`${sourceLabel}\` (${sourceType})  →  \`${sourceCount.toLocaleString()}\` incremental rows`,
    `**Target:** \`${targetTable}\`  →  \`${targetCount.toLocaleString()}\` rows received since last watermark`,
    `**Key columns:** ${keyColumns.map(k => `\`${k}\``).join(", ")}`,
    "",
    "#### Incremental Load Summary",
    "",
    `| Check | Count | Status |`,
    `|-------|-------|--------|`,
    `| Matched (correctly loaded) | ${matched.toLocaleString()} | ${matched > 0 ? "✅" : "—"} |`,
    `| **Missing in target** (source records not loaded) | **${missing.length.toLocaleString()}** | ${missing.length === 0 ? "✅ None" : "❌ FAIL"} |`,
    `| Extra in target (not in source batch) | ${extra.length.toLocaleString()} | ${extra.length === 0 ? "✅ None" : "⚠️ Review"} |`,
    `| Changed (value mismatches) | ${changed.length.toLocaleString()} | ${changed.length === 0 ? "✅ None" : "⚠️ FAIL"} |`,
    "",
  ];

  // ── Missing records ───────────────────────────────────────────────────────
  if (missing.length > 0) {
    lines.push("#### Missing Records — Source Records NOT Loaded into Target");
    lines.push("");
    lines.push(`These ${missing.length.toLocaleString()} source record(s) exist in the incremental batch but were not found in the target:`);
    lines.push("");
    lines.push(_formatRowsAsTable(missing.slice(0, SAMPLE_SIZE), keyColumns));
    if (missing.length > SAMPLE_SIZE) {
      lines.push(``, `*(${missing.length - SAMPLE_SIZE} additional records omitted — showing first ${SAMPLE_SIZE})*`);
    }
    lines.push("");
  } else {
    lines.push("**All incremental source records are present in the target.** ✅");
    lines.push("");
  }

  // ── Changed records ───────────────────────────────────────────────────────
  if (changed.length > 0) {
    lines.push("#### Changed Records — Column Value Mismatches");
    lines.push("");
    lines.push(`These ${changed.length.toLocaleString()} record(s) exist in both source and target but have differing column values:`);
    lines.push("");
    const sampleChanged = changed.slice(0, SAMPLE_SIZE);
    for (const c of sampleChanged) {
      const keyStr = keyColumns.map(k => `${k}=${c.sourceRow[k] ?? ""}`).join(", ");
      lines.push(`**Record key:** \`${keyStr}\``);
      lines.push(`| Column | Source Value | Target Value |`);
      lines.push(`|--------|-------------|--------------|`);
      for (const d of c.diffs.slice(0, CHANGED_COLS)) {
        lines.push(`| \`${d.column}\` | ${_truncate(d.source, 60)} | ${_truncate(d.target, 60)} |`);
      }
      if (c.diffs.length > CHANGED_COLS) {
        lines.push(`| *(${c.diffs.length - CHANGED_COLS} more columns differ)* | — | — |`);
      }
      lines.push("");
    }
    if (changed.length > SAMPLE_SIZE) {
      lines.push(`*(${changed.length - SAMPLE_SIZE} additional changed records omitted)*`);
      lines.push("");
    }
  }

  // ── Extra records ─────────────────────────────────────────────────────────
  if (extra.length > 0) {
    lines.push("#### Extra Records in Target — Not Present in Source Batch (informational)");
    lines.push("");
    lines.push(`These ${extra.length.toLocaleString()} record(s) exist in the target incremental window but were not found in the source batch:`);
    lines.push("");
    lines.push(_formatRowsAsTable(extra.slice(0, SAMPLE_SIZE), keyColumns));
    if (extra.length > SAMPLE_SIZE) {
      lines.push(``, `*(${extra.length - SAMPLE_SIZE} additional records omitted)*`);
    }
    lines.push("");
  }

  // ── Verdict ───────────────────────────────────────────────────────────────
  lines.push("#### Verdict");
  lines.push("");
  if (!hasIssues) {
    lines.push(`**PASS** — All ${sourceCount.toLocaleString()} incremental records were correctly loaded into \`${targetTable}\`. ✅`);
  } else {
    const issues = [];
    if (missing.length)  issues.push(`${missing.length.toLocaleString()} missing record(s)`);
    if (changed.length)  issues.push(`${changed.length.toLocaleString()} changed record(s)`);
    if (extra.length)    issues.push(`${extra.length.toLocaleString()} extra record(s)`);
    lines.push(`**FAIL** — Incremental load issues detected: ${issues.join(", ")}. ❌`);
    lines.push(`Investigate the ETL pipeline for \`${targetTable}\` and re-run the incremental load.`);
  }

  return lines.join("\n");
}

// ── Formatting helpers ────────────────────────────────────────────────────────

function _formatRowsAsTable(rows, keyColumns) {
  if (!rows.length) return "*(no rows)*";
  const allCols   = Object.keys(rows[0]);
  const keyCols   = keyColumns.filter(k => allCols.includes(k));
  const extraCols = allCols.filter(c => !keyCols.includes(c)).slice(0, 5);
  const showCols  = [...keyCols, ...extraCols];
  const header    = `| ${showCols.join(" | ")} |`;
  const sep       = `| ${showCols.map(() => "---").join(" | ")} |`;
  const dataRows  = rows.map(r =>
    `| ${showCols.map(c => _truncate(String(r[c] ?? "").replace(/\|/g, "\\|"), 50)).join(" | ")} |`
  );
  return [header, sep, ...dataRows].join("\n");
}

function _truncate(str, max) {
  return str.length <= max ? str : `${str.slice(0, max - 1)}…`;
}

// ── Utility ───────────────────────────────────────────────────────────────────

function _uppercaseKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k.toUpperCase()] = v;
  }
  return out;
}
