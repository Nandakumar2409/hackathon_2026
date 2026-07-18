/**
 * SQL Transformation Parser
 *
 * Deterministic extraction of source/target tables, join conditions,
 * filters, window functions, and aggregations from SQL ETL files.
 * Returns an array of TransformationResult objects (one per INSERT/MERGE/CREATE
 * statement found in the file).
 */

import path from "path";

// ── Utilities ─────────────────────────────────────────────────────────────────

function stripComments(sql) {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitFullName(name) {
  const parts = name.replace(/["`[\]]/g, "").split(".");
  if (parts.length === 3) return { database: parts[0], schema: parts[1], table: parts[2] };
  if (parts.length === 2) return { database: null, schema: parts[0], table: parts[1] };
  return { database: null, schema: null, table: parts[0] };
}

const RESERVED = new Set([
  "SELECT","FROM","WHERE","JOIN","ON","AND","OR","NOT","IN","EXISTS",
  "GROUP","ORDER","BY","HAVING","LIMIT","OFFSET","UNION","ALL","AS",
  "CASE","WHEN","THEN","ELSE","END","WITH","DISTINCT","TOP","OVER",
  "PARTITION","VALUES","SET","INTO","INNER","LEFT","RIGHT","FULL",
  "OUTER","CROSS","LATERAL","APPLY","USING","NATURAL",
]);

function isReserved(word) {
  return RESERVED.has(word.toUpperCase());
}

// ── Column mapping extraction ─────────────────────────────────────────────────

function extractColumnMappings(selectClause) {
  if (!selectClause) return [];
  const mappings = [];

  // Split on commas that are NOT inside parentheses
  const cols = [];
  let depth = 0, cur = "";
  for (const ch of selectClause) {
    if (ch === "(") { depth++; cur += ch; }
    else if (ch === ")") { depth--; cur += ch; }
    else if (ch === "," && depth === 0) { cols.push(cur.trim()); cur = ""; }
    else { cur += ch; }
  }
  if (cur.trim()) cols.push(cur.trim());

  for (const col of cols) {
    const asMatch = col.match(/^(.+?)\s+AS\s+["'`\[]?(\w+)["'`\]]?$/i);
    if (asMatch) {
      const expr  = asMatch[1].trim();
      const alias = asMatch[2];
      const type  = classifyExpression(expr);
      mappings.push({ sourceColumn: expr.length < 80 ? expr : null, targetColumn: alias, transformationExpression: expr, transformationType: type, isDerived: type !== "direct", isCalculated: type === "calculated" || type === "aggregation" });
    } else {
      const bare = col.replace(/["'`[\]]/g, "").split(".").pop();
      if (bare && !isReserved(bare) && bare !== "*") {
        mappings.push({ sourceColumn: bare, targetColumn: bare, transformationExpression: null, transformationType: "direct", isDerived: false, isCalculated: false });
      }
    }
  }
  return mappings;
}

function classifyExpression(expr) {
  if (/\bOVER\s*\(/i.test(expr)) return "window";
  if (/\b(SUM|AVG|COUNT|MAX|MIN|STDDEV|VARIANCE|LISTAGG|STRING_AGG|ARRAY_AGG)\s*\(/i.test(expr)) return "aggregation";
  if (/\bCASE\b/i.test(expr)) return "derived";
  if (/[+\-*/%]|CONCAT|TRIM|UPPER|LOWER|SUBSTR|SUBSTRING|CAST|CONVERT|COALESCE|NVL|NULLIF/i.test(expr)) return "calculated";
  if (/['"]/.test(expr) || /^\d/.test(expr)) return "constant";
  return "direct";
}

// ── Main parser ───────────────────────────────────────────────────────────────

/**
 * Parse a SQL file and return an array of transformation mapping objects.
 * Each object corresponds to one INSERT/MERGE/CREATE statement.
 */
export function parseSql(content, fileName) {
  const cleaned = stripComments(content);
  const results = [];

  // Split on statement boundaries (crude but effective for most ETL SQL)
  const stmts = cleaned.split(/(?<=;)\s*/);

  for (const stmt of stmts) {
    const r = parseStatement(stmt.trim());
    if (r && r.targetTable) results.push(r);
  }

  // If no target was found, try to parse the whole content as one statement
  if (!results.length) {
    const r = parseStatement(cleaned);
    if (r && r.targetTable) results.push(r);
  }

  // Tag with file name if no target
  if (!results.length && /\bFROM\b/i.test(cleaned)) {
    const r = parseStatement(cleaned);
    if (r && r.sourceTables.length) {
      r.targetTable = path.basename(fileName, path.extname(fileName));
      r.transformationType = r.transformationType || "sql_script";
      results.push(r);
    }
  }

  return results;
}

function parseStatement(stmt) {
  if (!stmt || stmt.length < 10) return null;

  const result = {
    targetTable:     null,
    targetSchema:    null,
    targetDatabase:  null,
    sourceTables:    [],
    columnMappings:  [],
    joinConditions:  [],
    lookupTables:    [],
    filters:         null,
    businessRules:   null,
    transformationType: null,
    windowFunctions: [],
    aggregations:    [],
  };

  const upper = stmt.toUpperCase();

  // ── Detect transformation type ──
  if (/\bMERGE\s+(INTO\s+)?/i.test(stmt))                    result.transformationType = "merge";
  else if (/\bINSERT\s+(OVERWRITE\s+)?INTO\b/i.test(stmt))   result.transformationType = "insert";
  else if (/\bCREATE\s+(OR\s+REPLACE\s+)?(TABLE|VIEW)\b/i.test(stmt)) result.transformationType = "create_as_select";
  else if (/\bUPDATE\b/i.test(stmt))                         result.transformationType = "update";
  else return null; // not an ETL statement

  // ── Extract target ──
  const targetRx = /(?:INSERT\s+(?:OVERWRITE\s+)?INTO|MERGE\s+(?:INTO\s+)?|CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW))\s+([\w."'`\[\].]+)/i;
  const tm = stmt.match(targetRx);
  if (tm) {
    const parts = splitFullName(tm[1]);
    result.targetDatabase = parts.database;
    result.targetSchema   = parts.schema;
    result.targetTable    = parts.table;
  }

  // ── Extract SELECT clause for column mappings ──
  const selectMatch = stmt.match(/\bSELECT\b(.+?)\bFROM\b/is);
  if (selectMatch) {
    result.columnMappings = extractColumnMappings(selectMatch[1]);
  }

  // ── Extract FROM sources ──
  const fromRx = /\bFROM\s+([\w."'`\[\].]+)(?:\s+(?:AS\s+)?(\w+))?/gi;
  let m;
  while ((m = fromRx.exec(stmt)) !== null) {
    const word = m[1].replace(/["`[\]]/g, "");
    if (!isReserved(word) && !word.includes("(")) {
      const parts = splitFullName(word);
      result.sourceTables.push({ ...parts, alias: m[2] || null });
    }
  }

  // ── Extract JOINs ──
  const joinRx = /\b(?:INNER\s+|LEFT\s+(?:OUTER\s+)?|RIGHT\s+(?:OUTER\s+)?|FULL\s+(?:OUTER\s+)?|CROSS\s+)?JOIN\s+([\w."'`\[\].]+)(?:\s+(?:AS\s+)?(\w+))?\s+ON\s+([^,;(]+?)(?=\b(?:JOIN|WHERE|GROUP|ORDER|HAVING)\b|$)/gi;
  while ((m = joinRx.exec(stmt)) !== null) {
    const word = m[1].replace(/["`[\]]/g, "");
    if (!isReserved(word)) {
      const parts = splitFullName(word);
      result.sourceTables.push({ ...parts, alias: m[2] || null });
      result.joinConditions.push(m[3].trim().slice(0, 300));
      result.lookupTables.push(parts.table);
    }
  }

  // ── Dedup sources, remove target ──
  const seen = new Set();
  result.sourceTables = result.sourceTables.filter((t) => {
    const k = t.table.toUpperCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return k !== (result.targetTable || "").toUpperCase();
  });
  result.lookupTables = [...new Set(
    result.lookupTables.filter((t) => t.toUpperCase() !== (result.targetTable || "").toUpperCase())
  )];

  // ── Detect window functions ──
  const wfRx = /\b(ROW_NUMBER|RANK|DENSE_RANK|NTILE|LAG|LEAD|FIRST_VALUE|LAST_VALUE|CUME_DIST|PERCENT_RANK)\s*\(/gi;
  while ((m = wfRx.exec(stmt)) !== null) result.windowFunctions.push(m[1].toUpperCase());
  result.windowFunctions = [...new Set(result.windowFunctions)];

  // ── Detect aggregations ──
  if (/\bGROUP\s+BY\b/i.test(stmt)) {
    const aggRx = /\b(SUM|AVG|COUNT|MAX|MIN|STDDEV|VARIANCE|LISTAGG|STRING_AGG|ARRAY_AGG|PERCENTILE_CONT)\s*\(/gi;
    while ((m = aggRx.exec(stmt)) !== null) result.aggregations.push(m[1].toUpperCase());
    result.aggregations = [...new Set(result.aggregations)];
  }

  // ── Extract WHERE filter ──
  const whereM = stmt.match(/\bWHERE\s+(.+?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bHAVING\b|\bLIMIT\b|$)/is);
  if (whereM) result.filters = whereM[1].trim().slice(0, 500);

  return result;
}
