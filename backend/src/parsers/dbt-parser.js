/**
 * dbt Model Parser
 *
 * Extracts source and target metadata from dbt SQL models (.sql files
 * with Jinja2 macros) and dbt YAML schema files.
 *
 * dbt naming convention: the target table name = the model file name (without .sql).
 */

import path from "path";

// ── dbt SQL model parser ──────────────────────────────────────────────────────

export function parseDbtModel(content, fileName) {
  const modelName = path.basename(fileName, ".sql");

  const result = {
    targetTable:     modelName,
    targetSchema:    null,
    targetDatabase:  null,
    sourceTables:    [],
    columnMappings:  [],
    joinConditions:  [],
    lookupTables:    [],
    filters:         null,
    businessRules:   null,
    transformationType: "dbt_model",
    windowFunctions: [],
    aggregations:    [],
  };

  // {{ ref('model_name') }} → upstream dbt model (same project)
  const refRx = /\{\{\s*ref\s*\(\s*["'](\w+)["']\s*\)\s*\}\}/gi;
  let m;
  while ((m = refRx.exec(content)) !== null) {
    const tbl = m[1];
    if (!result.sourceTables.find((s) => s.table === tbl)) {
      result.sourceTables.push({ database: null, schema: null, table: tbl, alias: null, refType: "dbt_ref" });
    }
  }

  // {{ source('source_name', 'table_name') }} → external source
  const srcRx = /\{\{\s*source\s*\(\s*["'](\w+)["']\s*,\s*["'](\w+)["']\s*\)\s*\}\}/gi;
  while ((m = srcRx.exec(content)) !== null) {
    const tbl = m[2];
    if (!result.sourceTables.find((s) => s.table === tbl)) {
      result.sourceTables.push({ database: null, schema: m[1], table: tbl, alias: null, refType: "dbt_source" });
    }
  }

  // Strip Jinja macros to parse plain SQL for window functions / aggregations
  const plainSql = content
    .replace(/\{\{[\s\S]*?\}\}/g, "PLACEHOLDER")
    .replace(/\{%-?[\s\S]*?-%?\}/g, "");

  if (/\bOVER\s*\(/i.test(plainSql)) {
    const wfRx = /\b(ROW_NUMBER|RANK|DENSE_RANK|NTILE|LAG|LEAD|FIRST_VALUE|LAST_VALUE)\s*\(/gi;
    while ((m = wfRx.exec(plainSql)) !== null) result.windowFunctions.push(m[1].toUpperCase());
    result.windowFunctions = [...new Set(result.windowFunctions)];
  }

  if (/\bGROUP\s+BY\b/i.test(plainSql)) {
    const aggRx = /\b(SUM|AVG|COUNT|MAX|MIN|LISTAGG|STRING_AGG|ARRAY_AGG)\s*\(/gi;
    while ((m = aggRx.exec(plainSql)) !== null) result.aggregations.push(m[1].toUpperCase());
    result.aggregations = [...new Set(result.aggregations)];
  }

  // Simple column extraction from SELECT ... FROM
  const selectMatch = plainSql.match(/\bSELECT\b(.+?)\bFROM\b/is);
  if (selectMatch) {
    const cols = selectMatch[1].split(",").map((c) => c.trim()).filter(Boolean);
    for (const col of cols) {
      const asMatch = col.match(/^.+?\s+AS\s+["'`]?(\w+)["'`]?$/i);
      const name = asMatch ? asMatch[1] : col.replace(/["'`[\]]/g, "").split(".").pop();
      if (name && !/\s/.test(name) && name !== "*") {
        result.columnMappings.push({
          sourceColumn: name, targetColumn: name,
          transformationExpression: null, transformationType: "direct",
          isDerived: false, isCalculated: false,
        });
      }
    }
  }

  return result.sourceTables.length ? [result] : [];
}

// ── dbt YAML schema parser ────────────────────────────────────────────────────

/**
 * Parse a dbt sources/schema YAML file.
 * Returns an array of { source, tables } objects describing configured sources.
 * This is informational metadata — not transformation mappings — but can seed
 * the column catalogue if needed.
 */
export function parseDbtYaml(content) {
  const sources = [];

  // Very lightweight YAML extraction (avoids adding a yaml dependency)
  // Looks for: sources: - name: X  tables: - name: Y
  const sourceBlocks = content.split(/^- name:/m).slice(1);
  for (const block of sourceBlocks) {
    const nameMatch = block.match(/^\s*(\w+)/);
    if (!nameMatch) continue;
    const sourceName = nameMatch[1];
    const tableMatches = [...block.matchAll(/tables:[\s\S]*?- name:\s*(\w+)/gi)];
    const tables = tableMatches.map((tm) => tm[1]);
    if (tables.length) sources.push({ source: sourceName, tables });
  }

  return sources;
}
