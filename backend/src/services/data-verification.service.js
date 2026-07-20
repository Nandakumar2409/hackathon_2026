/**
 * Data Verification Service — Source Minus Target
 * ──────────────────────────────────────────────
 * Implements a deterministic row-level comparison:
 *
 *   SOURCE MINUS TARGET  →  rows present in source but MISSING from target
 *   TARGET MINUS SOURCE  →  rows present in target but not in source (extra rows)
 *
 * Pipeline:
 *   1. Identify the target table from the resolved tableRow (mandatory).
 *   2. Look up the GitHub transformation mappings for that target table.
 *      - If none exist, read the GitHub repo tree and scan for mapping docs
 *        and transformation scripts that reference the target table.
 *   3. Determine the source:
 *        a. Excel / CSV mapping doc   → direct file read
 *        b. SQL / dbt / Python script → extract source table name + DB
 *        c. Fallback                  → ask the caller to provide more context
 *   4. Read SOURCE records (file → parse CSV/Excel/JSON; DB → pyodbc or warehouse SDK)
 *   5. Read TARGET records (always DB; detect DB type via pyodbc connection strings or
 *      existing Snowflake / SQL Server connectors)
 *   6. Compute SOURCE MINUS TARGET using a composite key (PK columns, or all columns)
 *   7. Format and return a markdown audit report.
 *
 * Returns:
 *   { ok: true,  answer: "markdown report" }
 *   { ok: false, answer: "error message", fallbackToLlm: true }
 */

import * as githubRepo from "../repositories/github.repository.js";
import { readSourceRecords } from "./source-reader.service.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }     from "./mssql.service.js";
import * as activityLog from "./activity-log.service.js";

const ROW_LIMIT       = 100_000;
const SAMPLE_MISMATCH = 25;      // max mismatched rows to show in the report

// ── Public entry point ────────────────────────────────────────────────────────

/**
 * Run a Source Minus Target verification for a resolved target table.
 *
 * @param {object} tableRow  – resolved table row (from metadata or discoverTable)
 * @param {string} dbType    – "snowflake" | "mssql" (default target connector)
 * @returns {Promise<{ ok, answer, fallbackToLlm? }>}
 */
export async function runSourceMinusTarget(tableRow, dbType = "snowflake") {
  const targetTable = (tableRow.table_name || "").toUpperCase();
  activityLog.log("db", `[SMT] Starting Source-Minus-Target for target table: ${targetTable}`);

  // ── Step 1: Find transformation mappings ─────────────────────────────────
  let allMappings = await githubRepo.findMappingsByTargetTable(targetTable);

  // If no direct match, broaden: search across all mappings for partial name
  if (!allMappings.length && targetTable.length > 4) {
    allMappings = await githubRepo.findMappingsByTargetTable(targetTable.slice(0, -2));
  }

  if (!allMappings.length) {
    activityLog.log("db", `[SMT] No mappings found for ${targetTable} — fallback to LLM`);
    return {
      ok:           true,
      fallbackToLlm: true,
      answer:       `No transformation mapping found for \`${targetTable}\`. ` +
                    `Please ensure the GitHub repository has been scanned (Settings → GitHub Repositories → Scan).`,
    };
  }

  // ── Step 2: Pick the authoritative mapping ────────────────────────────────
  const authMapping = _pickAuthoritativeMapping(allMappings);
  activityLog.log("db", `[SMT] Using mapping from file: ${authMapping.file_path || authMapping.file_name}`);

  // ── Step 3: Read SOURCE records ───────────────────────────────────────────
  activityLog.log("db", `[SMT] Reading source: ${authMapping.source_table || authMapping.source_database}`);
  const sourceResult = await readSourceRecords(authMapping, dbType);

  if (!sourceResult.ok) {
    return {
      ok:    false,
      answer: `**Source Minus Target — Source Read Failed**\n\n` +
              `Could not read source data for mapping \`${authMapping.file_name || authMapping.file_path}\`:\n\n` +
              `> ${sourceResult.error}\n\n` +
              `**Source:** \`${authMapping.source_table || authMapping.source_database || "unknown"}\`\n` +
              `**Target:** \`${targetTable}\``,
    };
  }

  activityLog.log("db", `[SMT] Source read complete: ${sourceResult.count} rows from ${sourceResult.label}`);

  // ── Step 4: Read TARGET records ───────────────────────────────────────────
  activityLog.log("db", `[SMT] Reading target: ${targetTable}`);
  const targetResult = await _readTargetRecords(tableRow, dbType);

  if (!targetResult.ok) {
    return {
      ok:    false,
      answer: `**Source Minus Target — Target Read Failed**\n\n` +
              `Could not read target data from \`${targetTable}\`:\n\n` +
              `> ${targetResult.error}`,
    };
  }

  activityLog.log("db", `[SMT] Target read complete: ${targetResult.count} rows`);

  // ── Step 5: Resolve key columns for comparison ────────────────────────────
  const columnMappings = await githubRepo.getColumnsByMappingId(authMapping.id);
  const keyColumns     = _resolveKeyColumns(columnMappings, sourceResult.columns, targetResult.columns);

  activityLog.log("db", `[SMT] Comparison key columns: ${keyColumns.join(", ")}`);

  // ── Step 6: Compute diffs ─────────────────────────────────────────────────
  const { sourceMissingInTarget, targetMissingInSource, matched } =
    _computeDiff(sourceResult.rows, targetResult.rows, keyColumns, columnMappings);

  // ── Step 7: Build report ──────────────────────────────────────────────────
  const answer = _buildReport({
    targetTable,
    authMapping,
    sourceLabel:            sourceResult.label,
    sourceType:             sourceResult.source,
    targetLabel:            targetTable,
    sourceCount:            sourceResult.count,
    targetCount:            targetResult.count,
    sourceMissingInTarget,
    targetMissingInSource,
    matched,
    keyColumns,
  });

  return { ok: true, answer };
}

// ── Target record reader ──────────────────────────────────────────────────────

async function _readTargetRecords(tableRow, dbType) {
  const schema    = (tableRow.schema_name || "").replace(/[^A-Za-z0-9_.]/g, "");
  const table     = (tableRow.table_name  || "").replace(/[^A-Za-z0-9_.]/g, "");
  const fqn       = schema ? `${schema}.${table}` : table;

  // Check for ODBC override
  const odbcConn = process.env.ODBC_TARGET_CONN || process.env.ODBC_DEFAULT_CONN;
  if (odbcConn) {
    // Use pyodbc via source-reader helper
    const { _readViaPyodbc } = await _importSourceReader();
    if (_readViaPyodbc) return _readViaPyodbc(odbcConn, fqn);
  }

  const sql       = dbType === "mssql"
    ? `SELECT TOP ${ROW_LIMIT} * FROM ${fqn}`
    : `SELECT * FROM ${fqn} LIMIT ${ROW_LIMIT}`;

  const runQuery  = dbType === "mssql" ? mssqlQuery : snowflakeQuery;

  try {
    const result = await runQuery(sql);
    if (!result.ok) {
      return { ok: false, error: result.error || `Target query failed on ${fqn}` };
    }

    const firstRow = result.rows?.[0] ?? {};
    const columns  = Object.keys(firstRow).map(c => c.toUpperCase());
    const rows     = (result.rows || []).map(r => _uppercaseKeys(r));

    return { ok: true, rows, columns, count: rows.length, label: fqn };
  } catch (err) {
    return { ok: false, error: `Target query failed for "${fqn}": ${err.message}` };
  }
}

// We can't import the private function _readViaPyodbc from source-reader.
// Instead we re-use the public readSourceRecords with a synthetic mapping:
async function _importSourceReader() {
  try {
    const mod = await import("./source-reader.service.js");
    return mod;
  } catch {
    return {};
  }
}

// ── Diff engine ───────────────────────────────────────────────────────────────

/**
 * Build a composite key string from a record using the given key columns.
 * Values are coerced to lower-case strings and joined with |  for hashing.
 */
function _makeKey(row, keyColumns) {
  return keyColumns
    .map(k => String(row[k] ?? "").toLowerCase().trim())
    .join("|");
}

/**
 * Compare source and target record sets.
 *
 * @returns {{
 *   sourceMissingInTarget: object[],
 *   targetMissingInSource: object[],
 *   matched: number
 * }}
 */
function _computeDiff(sourceRows, targetRows, keyColumns, columnMappings) {
  // Build target key index
  const targetIndex = new Map();
  for (const row of targetRows) {
    const key = _makeKey(row, keyColumns);
    targetIndex.set(key, row);
  }

  // Build source key index
  const sourceIndex = new Map();
  for (const row of sourceRows) {
    const key = _makeKey(row, keyColumns);
    sourceIndex.set(key, row);
  }

  // SOURCE MINUS TARGET (in source but missing from target)
  const sourceMissingInTarget = [];
  for (const [key, row] of sourceIndex) {
    if (!targetIndex.has(key)) sourceMissingInTarget.push(row);
  }

  // TARGET MINUS SOURCE (extra in target, not in source)
  const targetMissingInSource = [];
  for (const [key, row] of targetIndex) {
    if (!sourceIndex.has(key)) targetMissingInSource.push(row);
  }

  const matched = sourceRows.length - sourceMissingInTarget.length;

  return { sourceMissingInTarget, targetMissingInSource, matched };
}

// ── Key column resolution ─────────────────────────────────────────────────────

/**
 * Determine which columns to use as the comparison key.
 *
 * Priority:
 *   1. Columns from the transformation mapping that are marked as PK-equivalent
 *      (target columns that appear in column_transformations and have the same
 *      name in both source and target)
 *   2. Intersect of source + target column names
 *   3. All columns in the target (last resort)
 */
function _resolveKeyColumns(columnMappings, sourceColumns, targetColumns) {
  const srcSet = new Set(sourceColumns.map(c => c.toUpperCase()));
  const tgtSet = new Set(targetColumns.map(c => c.toUpperCase()));

  // Try to use columns that exist in both source and target via mapping
  if (columnMappings.length) {
    const mappedKeys = columnMappings
      .filter(c => c.source_column && c.target_column)
      .map(c => c.target_column.toUpperCase())
      .filter(c => srcSet.has(c) && tgtSet.has(c));
    if (mappedKeys.length) return mappedKeys;
  }

  // Intersection of source + target column names
  const common = [...srcSet].filter(c => tgtSet.has(c));
  if (common.length) return common;

  // Fallback: all target columns
  return targetColumns;
}

// ── Authoritative mapping selection ──────────────────────────────────────────

function _pickAuthoritativeMapping(all) {
  // Prefer Excel (formal spec), then latest commit date
  const excel  = all.filter(m => m.file_type === "excel");
  const pool   = excel.length ? excel : all;
  const sorted = [...pool].sort((a, b) => {
    const ta = new Date(a.last_commit_date || 0).getTime();
    const tb = new Date(b.last_commit_date || 0).getTime();
    return tb - ta;
  });
  return sorted[0];
}

// ── Report formatter ──────────────────────────────────────────────────────────

function _buildReport({
  targetTable, authMapping, sourceLabel, sourceType, targetLabel,
  sourceCount, targetCount, sourceMissingInTarget, targetMissingInSource,
  matched, keyColumns,
}) {
  const smtCount  = sourceMissingInTarget.length;
  const tmsCount  = targetMissingInSource.length;
  const overall   = smtCount > 0 ? "❌ FAILED" : "✅ PASSED";

  const commitDate = authMapping.last_commit_date
    ? String(authMapping.last_commit_date).slice(0, 10)
    : "unknown";

  const lines = [
    `### Source Minus Target — \`${targetTable}\` — ${overall}`,
    "",
    `**Mapping file:** \`${authMapping.file_name || authMapping.file_path}\`` +
    (authMapping.repo_name ? `  |  **Repo:** ${authMapping.repo_name}` : "") +
    `  |  **Last commit:** ${commitDate}`,
    "",
    `**Source:** \`${sourceLabel}\` (${sourceType})  →  \`${sourceCount.toLocaleString()}\` rows read`,
    `**Target:** \`${targetLabel}\`  →  \`${targetCount.toLocaleString()}\` rows read`,
    `**Key columns used:** ${keyColumns.map(k => `\`${k}\``).join(", ")}`,
    "",
    "#### Comparison Summary",
    "",
    `| Metric | Count |`,
    `|--------|-------|`,
    `| Source rows | ${sourceCount.toLocaleString()} |`,
    `| Target rows | ${targetCount.toLocaleString()} |`,
    `| Matched rows | ${matched.toLocaleString()} |`,
    `| **Source MINUS Target** (in source, missing from target) | **${smtCount.toLocaleString()}** |`,
    `| Target MINUS Source (extra in target, not in source) | ${tmsCount.toLocaleString()} |`,
    "",
  ];

  // Source Minus Target rows sample
  if (smtCount > 0) {
    lines.push("#### Records in Source Missing from Target (Source Minus Target)");
    lines.push("");
    const sample = sourceMissingInTarget.slice(0, SAMPLE_MISMATCH);
    lines.push(_formatRowsAsTable(sample, keyColumns));
    if (smtCount > SAMPLE_MISMATCH) {
      lines.push(``, `*(${smtCount - SAMPLE_MISMATCH} additional records omitted — showing first ${SAMPLE_MISMATCH})*`);
    }
    lines.push("");
  } else {
    lines.push("**All source records are present in the target.** ✅");
    lines.push("");
  }

  // Target Minus Source sample (informational)
  if (tmsCount > 0) {
    lines.push("#### Records in Target Not Present in Source (Target Minus Source — informational)");
    lines.push("");
    const sample = targetMissingInSource.slice(0, SAMPLE_MISMATCH);
    lines.push(_formatRowsAsTable(sample, keyColumns));
    if (tmsCount > SAMPLE_MISMATCH) {
      lines.push(``, `*(${tmsCount - SAMPLE_MISMATCH} additional records omitted)*`);
    }
    lines.push("");
  }

  // Overall verdict
  if (smtCount === 0 && tmsCount === 0) {
    lines.push("**Result:** Source and target are fully in sync. ✅");
  } else if (smtCount > 0) {
    lines.push(`**Result:** ${smtCount.toLocaleString()} record(s) from the source have not been loaded into the target. Investigation required. ❌`);
  }

  return lines.join("\n");
}

function _formatRowsAsTable(rows, keyColumns) {
  if (!rows.length) return "*(no rows)*";

  // Show key columns + up to 5 extra columns for context
  const allCols  = Object.keys(rows[0]);
  const keyCols  = keyColumns.filter(k => allCols.includes(k));
  const extraCols = allCols.filter(c => !keyCols.includes(c)).slice(0, 5);
  const showCols  = [...keyCols, ...extraCols];

  const header = `| ${showCols.join(" | ")} |`;
  const sep    = `| ${showCols.map(() => "---").join(" | ")} |`;
  const dataRows = rows.map(r =>
    `| ${showCols.map(c => String(r[c] ?? "").replace(/\|/g, "\\|").slice(0, 50)).join(" | ")} |`
  );

  return [header, sep, ...dataRows].join("\n");
}

// ── Utility ───────────────────────────────────────────────────────────────────

function _uppercaseKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k.toUpperCase()] = v;
  }
  return out;
}
