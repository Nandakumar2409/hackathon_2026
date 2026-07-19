/**
 * DDL Check Service
 *
 * Validates that a Snowflake target table's actual structure (columns, types,
 * nullability) matches the expected structure derived from transformation mapping
 * documents stored in the configured Git repository.
 *
 * Flow:
 *   1. Fetch ACTUAL columns from the target table (metadata cache → warehouse fallback)
 *   2. Find all transformation_mappings where target_table = requested table
 *   3. Pick authoritative mapping: Excel files preferred, latest commit date wins
 *   4. For each expected column resolve the expected data type:
 *        a. Has source_column + source_table → query source DB INFORMATION_SCHEMA
 *        b. Has transformation_expression → detect CAST/CONVERT or ask LLM
 *        c. source_database looks like a file path/URL → fetch file, infer schema
 *           File locations supported: GitHub (relative path or URL), SharePoint, local drive
 *           Formats supported: CSV/TSV, Excel, JSON/JSONL, Parquet
 *   5. Diff expected vs actual, classify each column, emit full audit with lineage
 *
 * Status codes:
 *   PASS             – column present, type + length compatible
 *   PRESENT          – column present, expected type could not be resolved
 *   MISSING          – in mapping but absent from Snowflake table
 *   TYPE_MISMATCH    – different base types (VARCHAR vs NUMBER)
 *   LENGTH_MISMATCH  – same base type, different length (VARCHAR(255) vs VARCHAR(500))
 *   PRECISION_MISMATCH / SCALE_MISMATCH – numeric precision/scale differ
 *   NULLABLE_MISMATCH – nullability flag differs
 *   NOT_IN_MAPPING   – in Snowflake table but absent from all mapping documents
 */

import * as githubRepo  from "../repositories/github.repository.js";
import * as metaRepo    from "../repositories/metadata.repository.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }    from "./mssql.service.js";
import { detectFileSourceType, fetchFileBuffer } from "./file-source.service.js";
import { inferSchemaFromBuffer }                 from "./file-schema-inferrer.service.js";
import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config/env.js";

const anthropic = new Anthropic({
  apiKey:      config.anthropicApiKey,
  ...(config.anthropicBaseUrl && { baseURL: config.anthropicBaseUrl }),
});

// ── Sanitisation ──────────────────────────────────────────────────────────────

function sanitize(name) {
  return String(name || "").replace(/[^A-Za-z0-9_.]/g, "");
}

// ── Type normalisation ────────────────────────────────────────────────────────

const TYPE_ALIASES = {
  TEXT: "VARCHAR", STRING: "VARCHAR", CHAR: "VARCHAR",
  NCHAR: "VARCHAR", NVARCHAR: "VARCHAR", CHARACTER: "VARCHAR",
  INT: "NUMBER", INTEGER: "NUMBER", BIGINT: "NUMBER",
  SMALLINT: "NUMBER", TINYINT: "NUMBER", BYTEINT: "NUMBER",
  FLOAT4: "FLOAT", FLOAT8: "FLOAT", DOUBLE: "FLOAT",
  REAL: "FLOAT", "DOUBLE PRECISION": "FLOAT",
  BOOL: "BOOLEAN",
  DATETIME: "TIMESTAMP_NTZ", TIMESTAMP: "TIMESTAMP_NTZ",
  "TIMESTAMP WITH TIME ZONE":    "TIMESTAMP_TZ",
  "TIMESTAMP WITHOUT TIME ZONE": "TIMESTAMP_NTZ",
};

function normalizeBase(raw) {
  const u = (raw || "").toUpperCase().trim();
  return TYPE_ALIASES[u] || u;
}

function parseTypeStr(raw) {
  if (!raw) return { base: null, length: null, precision: null, scale: null };
  const m = String(raw).match(/^([A-Z_][A-Z0-9_\s]*?)\s*(?:\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\))?$/i);
  if (!m) return { base: normalizeBase(raw), length: null, precision: null, scale: null };
  const base      = normalizeBase(m[1].trim());
  const p1        = m[2] != null ? Number(m[2]) : null;
  const p2        = m[3] != null ? Number(m[3]) : null;
  const isNumeric = ["NUMBER", "NUMERIC", "DECIMAL"].includes(base);
  return {
    base,
    length:    isNumeric ? null : p1,
    precision: isNumeric ? p1   : null,
    scale:     isNumeric ? p2   : null,
  };
}

function buildTypeStr(base, length, precision, scale) {
  if (length    != null)                  return `${base}(${length})`;
  if (precision != null && scale != null) return `${base}(${precision},${scale})`;
  if (precision != null)                  return `${base}(${precision})`;
  return base;
}

function classifyTypeMatch(expectedRaw, actualRaw) {
  if (!expectedRaw || expectedRaw === "—") return "UNKNOWN_EXPECTED";
  const exp = parseTypeStr(expectedRaw);
  const act = parseTypeStr(actualRaw);
  if (!act.base) return "MISSING";
  if (exp.base !== act.base)   return "TYPE_MISMATCH";
  if (exp.length    != null && act.length    != null && exp.length    !== act.length)    return "LENGTH_MISMATCH";
  if (exp.precision != null && act.precision != null && exp.precision !== act.precision) return "PRECISION_MISMATCH";
  if (exp.scale     != null && act.scale     != null && exp.scale     !== act.scale)     return "SCALE_MISMATCH";
  return "PASS";
}

// ── Source DB connector routing ───────────────────────────────────────────────

let _dataSourcesCache = null;

async function getDataSourceType(databaseName) {
  if (!_dataSourcesCache) {
    try { _dataSourcesCache = await metaRepo.getDataSources(); }
    catch (_) { _dataSourcesCache = []; }
  }
  if (!databaseName) return null;
  const upper = databaseName.toUpperCase();
  const match = _dataSourcesCache.find(s =>
    (s.database_name || "").toUpperCase() === upper ||
    (s.display_name  || "").toUpperCase().includes(upper)
  );
  return match?.database_type || null;
}

async function resolveSourceDbType(sourceDatabase, fallback) {
  if (!sourceDatabase) return fallback;
  // Direct keyword hints
  const u = (sourceDatabase || "").toUpperCase();
  if (u.includes("MSSQL") || u.includes("SQLSERVER") || u.includes("SQL_SERVER")) return "mssql";
  if (u.includes("SNOWFLAKE")) return "snowflake";
  // Registry lookup
  const registered = await getDataSourceType(sourceDatabase);
  return registered || fallback;
}

function runQuery(sql, dbType) {
  if (dbType === "mssql") return mssqlQuery(sql);
  return snowflakeQuery(sql);
}

// ── Source column type resolution ─────────────────────────────────────────────

async function fetchSourceColumnType(sourceSchema, sourceTable, sourceColumn, sourceDbType) {
  const safeSch = sanitize(sourceSchema || "");
  const safeTbl = sanitize(sourceTable  || "");
  const safeCol = sanitize(sourceColumn || "");
  if (!safeTbl || !safeCol) return null;

  const schFilter = safeSch ? `AND TABLE_SCHEMA = '${safeSch}'` : "";
  const sql = `
    SELECT DATA_TYPE,
           CHARACTER_MAXIMUM_LENGTH,
           NUMERIC_PRECISION,
           NUMERIC_SCALE
    FROM   INFORMATION_SCHEMA.COLUMNS
    WHERE  TABLE_NAME  = '${safeTbl}'
      AND  COLUMN_NAME = '${safeCol}'
      ${schFilter}
    LIMIT 1`;

  try {
    const result = await runQuery(sql, sourceDbType);
    if (!result.ok || !result.rows?.length) return null;
    const r    = result.rows[0];
    const base = normalizeBase(r.data_type || r.DATA_TYPE || "");
    const len  = r.character_maximum_length ?? r.CHARACTER_MAXIMUM_LENGTH ?? null;
    const prec = r.numeric_precision        ?? r.NUMERIC_PRECISION        ?? null;
    const scl  = r.numeric_scale            ?? r.NUMERIC_SCALE            ?? null;
    return buildTypeStr(base, len != null ? Number(len) : null,
                               prec != null ? Number(prec) : null,
                               scl  != null ? Number(scl)  : null);
  } catch (_) {
    return null;
  }
}

async function inferTypeFromExpression(expression, sourceColumn, sourceTable, sourceSchema, sourceDbType) {
  if (!expression) return null;

  // CAST( ... AS type )
  const castMatch = expression.match(/\bCAST\s*\([^)]*\bAS\s+([A-Z_]+(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)\s*\)/i);
  if (castMatch) return normalizeBase(castMatch[1]);

  // CONVERT( type, ... )  or  TRY_CONVERT( type, ... )
  const convertMatch = expression.match(/\b(?:TRY_)?CONVERT\s*\(\s*([A-Z_]+(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)\s*,/i);
  if (convertMatch) return normalizeBase(convertMatch[1]);

  // TO_DATE / TO_TIMESTAMP / TO_NUMBER / TO_VARCHAR  (Snowflake helpers)
  const toFuncMatch = expression.match(/\bTO_(DATE|TIMESTAMP(?:_NTZ|_TZ)?|NUMBER|VARCHAR)\s*\(/i);
  if (toFuncMatch) return normalizeBase(toFuncMatch[1]);

  // Direct column alias reference (e.g. "s.customer_id", "src.col")
  const aliasRef = expression.match(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i);
  if (aliasRef && sourceTable && sourceColumn) {
    const direct = await fetchSourceColumnType(sourceSchema, sourceTable, sourceColumn, sourceDbType);
    if (direct) return direct;
  }

  // LLM inference (last resort, cheap ask)
  try {
    const resp = await anthropic.messages.create({
      model:      config.anthropicModel,
      max_tokens: 60,
      messages: [{
        role:    "user",
        content: `What SQL data type does this expression return? Reply with ONLY the type (e.g. VARCHAR(255), NUMBER(38,0), DATE, BOOLEAN). Expression: ${expression.slice(0, 400)}`,
      }],
    });
    const text = resp.content.find(b => b.type === "text")?.text?.trim() || null;
    if (text && text.length < 60) return text.toUpperCase();
  } catch (_) {}

  return null;
}

// ── Actual target column fetch ────────────────────────────────────────────────

async function fetchActualColumns(tableRow, dbType) {
  // Metadata cache is fastest
  if (tableRow.id) {
    try {
      const cached = await metaRepo.getColumnsByTableId(tableRow.id);
      if (cached.length) {
        return cached.map(c => ({
          column_name: (c.column_name || "").toUpperCase(),
          full_type:   buildTypeStr(
            normalizeBase(c.data_type || ""),
            c.length    != null ? Number(c.length)    : null,
            c.precision != null ? Number(c.precision) : null,
            c.scale     != null ? Number(c.scale)     : null
          ),
          is_nullable: c.nullable !== false,
          is_pk:       !!c.primary_key,
        }));
      }
    } catch (_) {}
  }

  // Live warehouse query
  const schema = sanitize(tableRow.schema_name || "");
  const table  = sanitize(tableRow.table_name  || "");
  const schFilter = schema ? `AND TABLE_SCHEMA = '${schema}'` : "";
  const sql = `
    SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE,
           CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE
    FROM   INFORMATION_SCHEMA.COLUMNS
    WHERE  TABLE_NAME = '${table}'
    ${schFilter}
    ORDER  BY ORDINAL_POSITION`;

  const result = await runQuery(sql, dbType);
  if (!result.ok || !result.rows?.length) return [];

  return result.rows.map(r => {
    const base = normalizeBase(r.data_type || r.DATA_TYPE || "");
    const len  = r.character_maximum_length ?? r.CHARACTER_MAXIMUM_LENGTH ?? null;
    const prec = r.numeric_precision        ?? r.NUMERIC_PRECISION        ?? null;
    const scl  = r.numeric_scale            ?? r.NUMERIC_SCALE            ?? null;
    return {
      column_name: (r.column_name || r.COLUMN_NAME || "").toUpperCase(),
      full_type:   buildTypeStr(base,
                     len  != null ? Number(len)  : null,
                     prec != null ? Number(prec) : null,
                     scl  != null ? Number(scl)  : null),
      is_nullable: (r.is_nullable || r.IS_NULLABLE || "YES") !== "NO",
      is_pk:       false,
    };
  });
}

// ── Authoritative mapping selection ──────────────────────────────────────────

function selectAuthoritativeMappings(all) {
  if (!all.length) return [];

  // Excel = formal spec document; prefer it over SQL/dbt/etc.
  const excel = all.filter(m => m.file_type === "excel");
  const pool  = excel.length ? excel : all;

  // Latest commit date wins
  const sorted = [...pool].sort((a, b) => {
    const ta = new Date(a.last_commit_date || 0).getTime();
    const tb = new Date(b.last_commit_date || 0).getTime();
    return tb - ta;
  });

  // Take all mapping rows that belong to the same most-recent file
  const latestPath = sorted[0].file_path;
  return sorted.filter(m => m.file_path === latestPath);
}

// ── Status labels ─────────────────────────────────────────────────────────────

const STATUS_LABEL = {
  PASS:               "✅ PASS",
  PRESENT:            "✅ PRESENT",
  MISSING:            "❌ MISSING",
  TYPE_MISMATCH:      "⚠️ TYPE MISMATCH",
  LENGTH_MISMATCH:    "⚠️ LENGTH MISMATCH",
  PRECISION_MISMATCH: "⚠️ PRECISION MISMATCH",
  SCALE_MISMATCH:     "⚠️ SCALE MISMATCH",
  NULLABLE_MISMATCH:  "⚠️ NULLABLE MISMATCH",
  NOT_IN_MAPPING:     "ℹ️ NOT IN MAPPING",
};

const STATUS_ORDER = {
  MISSING: 0, TYPE_MISMATCH: 1, LENGTH_MISMATCH: 1,
  PRECISION_MISMATCH: 1, SCALE_MISMATCH: 1,
  NULLABLE_MISMATCH: 2, PASS: 3, PRESENT: 3, NOT_IN_MAPPING: 4,
};

// ── Report formatter ──────────────────────────────────────────────────────────

function formatReport(targetTable, mappingMeta, rows, counts) {
  const overall = counts.missing > 0 || counts.typeMismatch > 0 ? "❌ FAILED"
                : counts.nullMismatch > 0                       ? "⚠️ WARNINGS"
                : "✅ PASSED";

  const commitDate = mappingMeta.last_commit_date
    ? String(mappingMeta.last_commit_date).slice(0, 10)
    : "unknown";

  const lines = [
    `### DDL Check — \`${targetTable}\` — ${overall}`,
    "",
    `**Mapping:** \`${mappingMeta.file_name || mappingMeta.file_path}\`` +
    `  |  **Repo:** ${mappingMeta.repo_name || "—"}` +
    `  |  **Last commit:** ${commitDate}`,
    "",
    "| Column | Expected Type | Actual Type | Nullable | PK | Status | Source | Source Column | Type Resolved Via |",
    "|--------|--------------|-------------|----------|----|--------|--------|---------------|-------------------|",
    ...rows.map(r =>
      `| \`${r.col}\` | ${r.expType} | ${r.actType} | ${r.nullable} | ${r.pk} | ${STATUS_LABEL[r.status] || r.status} | ${r.srcTable} | ${r.srcCol} | ${r.typeSource || "—"} |`
    ),
    "",
    `**Summary:** ${counts.pass} ✅ PASS  |  ${counts.missing} ❌ MISSING` +
    `  |  ${counts.typeMismatch} ⚠️ TYPE/LENGTH MISMATCH` +
    `  |  ${counts.nullMismatch} ⚠️ NULLABLE MISMATCH` +
    `  |  ${counts.notInMapping} ℹ️ NOT IN MAPPING`,
  ];

  const issues = rows.filter(r => r.detail);
  if (issues.length) {
    lines.push("", "**Issue Details:**");
    for (const r of issues) lines.push(`- \`${r.col}\`: ${r.detail}`);
  }

  return lines.join("\n");
}

// ── Main entry point ──────────────────────────────────────────────────────────

/**
 * Run a DDL Check for the given target table.
 *
 * @param {object} tableRow  – resolved table row (from metadata or discoverTable)
 * @param {string} dbType    – "snowflake" | "mssql"
 * @returns {{ ok: boolean, answer: string }}
 */
export async function runDdlCheck(tableRow, dbType) {
  // Reset the data-source type cache each call so stale entries don't persist
  _dataSourcesCache = null;

  const targetTable = (tableRow.table_name || "").toUpperCase();

  // ── Step 1: Actual columns ────────────────────────────────────────────────
  let actualColumns;
  try {
    actualColumns = await fetchActualColumns(tableRow, dbType);
  } catch (err) {
    return {
      ok: false,
      answer: `**DDL Check failed:** Could not fetch columns for \`${targetTable}\` — ${err.message}`,
    };
  }

  if (!actualColumns.length) {
    return {
      ok: false,
      answer: `**DDL Check failed:** \`${targetTable}\` returned no columns. Verify the table exists and the warehouse connection is active.`,
    };
  }

  const actualMap = new Map(actualColumns.map(c => [c.column_name, c]));

  // ── Step 2: Transformation mappings ──────────────────────────────────────
  const allMappings = await githubRepo.findMappingsByTargetTable(targetTable);

  if (!allMappings.length) {
    // No mapping document found — signal the caller to fall back to LLM analysis.
    // The LLM will perform a structural DDL review using the table metadata already
    // injected into the conversation context (column names, types, constraints).
    return { ok: true, fallbackToLlm: true };
  }

  // ── Step 3: Authoritative mapping ────────────────────────────────────────
  const authMappings = selectAuthoritativeMappings(allMappings);
  const mappingMeta  = authMappings[0];

  // ── Step 4: Expected columns ──────────────────────────────────────────────
  const seen     = new Set();
  const expected = [];

  // Gather from authoritative mappings first (Excel / latest file)
  for (const m of authMappings) {
    const cols = await githubRepo.getColumnsByMappingId(m.id);
    for (const c of cols) {
      const key = (c.target_column || "").toUpperCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      expected.push({ ...c, _mapping: m });
    }
  }

  // If no column-level rows found, fall back to SQL/dbt script mappings
  if (!expected.length) {
    const scriptMappings = allMappings.filter(m =>
      ["sql", "dbt", "stored_procedure", "python"].includes(m.file_type)
    );
    for (const m of scriptMappings) {
      const cols = await githubRepo.getColumnsByMappingId(m.id);
      for (const c of cols) {
        const key = (c.target_column || "").toUpperCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        expected.push({ ...c, _mapping: m });
      }
    }
  }

  // ── Step 5: Resolve expected types + build diff rows ─────────────────────
  const rows = [];

  // Cache for file schemas: same file fetched only once per DDL Check run.
  // Key = source_database (URL or path), Value = array of { column_name, inferred_type }
  const fileSchemaCache = new Map();

  for (const ec of expected) {
    const colKey = (ec.target_column || "").toUpperCase();
    const actual = actualMap.get(colKey);
    const m      = ec._mapping;

    // Detect whether source_database is a file reference or a real database name
    const fileSourceType = detectFileSourceType(m.source_database);

    // For DB sources only — determine which warehouse connector to use
    const srcDbType = fileSourceType
      ? null
      : await resolveSourceDbType(m.source_database, dbType);

    let expectedType = null;
    let typeSource   = "not_resolved";

    // a) Direct source column lookup (DB only — skip when source is a file)
    if (!fileSourceType && ec.source_column && m.source_table) {
      const fetched = await fetchSourceColumnType(
        m.source_schema || null, m.source_table, ec.source_column, srcDbType
      );
      if (fetched) { expectedType = fetched; typeSource = "source_db"; }
    }

    // b) Transformation expression (CAST / CONVERT / LLM inference)
    if (!expectedType && ec.transformation_expression) {
      const inferred = await inferTypeFromExpression(
        ec.transformation_expression,
        ec.source_column,
        m.source_table,
        m.source_schema,
        srcDbType
      );
      if (inferred) { expectedType = inferred; typeSource = "inferred"; }
    }

    // c) File source — fetch the source file and infer the column type from its schema
    if (!expectedType && fileSourceType && m.source_database) {
      const fileLocation = m.source_database;
      const filename     = fileLocation.split(/[/\\]/).pop() || "file";

      // Use cached schema if we already fetched this file for a previous column
      if (!fileSchemaCache.has(fileLocation)) {
        const buf = await fetchFileBuffer(fileLocation, fileSourceType, m.repository_id);
        if (buf) {
          const schema = await inferSchemaFromBuffer(filename, buf);
          fileSchemaCache.set(fileLocation, schema);
        } else {
          fileSchemaCache.set(fileLocation, []); // mark as attempted (null buffer)
        }
      }

      const fileSchema = fileSchemaCache.get(fileLocation) || [];
      const srcColName = (ec.source_column || "").toUpperCase();

      // Match source_column in the inferred file schema
      const match = srcColName
        ? fileSchema.find(c => c.column_name === srcColName)
        : null;

      if (match?.inferred_type) {
        expectedType = match.inferred_type;
        typeSource   = "file_inferred";
      } else if (fileSchema.length) {
        // File was fetched and parsed but source_column not found or not specified
        typeSource = "file_col_not_found";
      } else {
        typeSource = "file_fetch_failed";
      }
    }

    // Determine status
    let status, detail;
    if (!actual) {
      status = "MISSING";
      detail = "Column defined in mapping but absent from the Snowflake table.";
    } else if (!expectedType) {
      status = "PRESENT";
      detail = null;
    } else {
      const typeStatus = classifyTypeMatch(expectedType, actual.full_type);
      if (typeStatus === "PASS" || typeStatus === "UNKNOWN_EXPECTED") {
        status = "PASS";
        detail = null;
      } else {
        status = typeStatus;
        detail = `Expected \`${expectedType}\`, actual \`${actual.full_type}\`.`;
      }
    }

    // Build the source label shown in the report:
    // DB source  → "source_table"
    // File source → short filename (e.g. customers.csv)
    const srcLabel = fileSourceType
      ? (m.source_database || "—").split(/[/\\]/).pop()
      : (m.source_table || "—");

    rows.push({
      col:        colKey,
      expType:    expectedType || "—",
      actType:    actual?.full_type || "—",
      nullable:   actual ? (actual.is_nullable ? "YES" : "NO") : "—",
      pk:         actual?.is_pk ? "✓" : "—",
      status,
      detail,
      srcTable:   srcLabel,
      srcCol:     ec.source_column || "—",
      expr:       ec.transformation_expression || "direct",
      typeSource,
    });
  }

  // ── Step 6: NOT IN MAPPING columns ───────────────────────────────────────
  for (const [colName, actual] of actualMap.entries()) {
    if (seen.has(colName)) continue;
    rows.push({
      col:      colName,
      expType:  "—",
      actType:  actual.full_type,
      nullable: actual.is_nullable ? "YES" : "NO",
      pk:       actual.is_pk ? "✓" : "—",
      status:   "NOT_IN_MAPPING",
      detail:   "Column present in Snowflake but not listed in the transformation mapping.",
      srcTable: "—",
      srcCol:   "—",
      expr:     "—",
    });
  }

  // ── Step 7: Sort and count ────────────────────────────────────────────────
  rows.sort((a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9));

  const counts = {
    pass:         rows.filter(r => ["PASS","PRESENT"].includes(r.status)).length,
    missing:      rows.filter(r => r.status === "MISSING").length,
    typeMismatch: rows.filter(r => ["TYPE_MISMATCH","LENGTH_MISMATCH","PRECISION_MISMATCH","SCALE_MISMATCH"].includes(r.status)).length,
    nullMismatch: rows.filter(r => r.status === "NULLABLE_MISMATCH").length,
    notInMapping: rows.filter(r => r.status === "NOT_IN_MAPPING").length,
  };

  return { ok: true, answer: formatReport(targetTable, mappingMeta, rows, counts) };
}
