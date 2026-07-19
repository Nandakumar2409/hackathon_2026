/**
 * Replaces {{PLACEHOLDER}} tokens in a parameterized SQL string with
 * runtime values resolved from the Metadata Repository.
 *
 * Supported placeholders
 * ──────────────────────
 *  {{DATABASE}}      physical database name
 *  {{SCHEMA}}        schema name
 *  {{TABLE}}         table name
 *  {{COLUMN}}        first / most relevant column
 *  {{PRIMARY_KEY}}   primary-key column(s) — comma-joined if multiple
 *  {{FOREIGN_KEY}}   foreign-key column(s) — comma-joined if multiple
 *  {{SOURCE_TABLE}}  source table (for CDC / comparison queries)
 *  {{TARGET_TABLE}}  target table
 *
 * Extra ad-hoc placeholders can be passed in the `extra` object without
 * requiring a schema change.
 */

function escapeKey(key) {
  return key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a replacement map from resolved metadata values.
 * All values are optional; omitted keys are left as-is in the SQL.
 */
export function buildReplacementParams({
  database,
  schema,
  table,
  column,
  primaryKey,
  foreignKey,
  sourceTable,
  targetTable,
  extra = {},
} = {}) {
  return {
    DATABASE:     database     || "",
    SCHEMA:       schema       || "",
    TABLE:        table        || "",
    COLUMN:       column       || "",
    PRIMARY_KEY:  primaryKey   || "",
    FOREIGN_KEY:  foreignKey   || "",
    SOURCE_TABLE: sourceTable  || "",
    TARGET_TABLE: targetTable  || "",
    ...extra,
  };
}

/**
 * Apply a replacement map to a parameterized SQL string.
 * Placeholders whose value is an empty string are left unchanged.
 */
export function applyReplacements(parameterizedSql, params) {
  let result = parameterizedSql;
  for (const [key, value] of Object.entries(params)) {
    if (value) {
      const re = new RegExp(`\\{\\{${escapeKey(key)}\\}\\}`, "g");
      result = result.replace(re, value);
    }
  }
  return result;
}

/**
 * Derive replacement params from a metadata_tables row + its columns.
 */
export function paramsFromMetadata(tableRow, columns = []) {
  const pkCols = columns.filter((c) => c.primary_key).map((c) => c.column_name);
  const fkCols = columns.filter((c) => c.foreign_key).map((c) => c.column_name);
  // Use a copy so the caller's array is not mutated by sort()
  const firstCol = [...columns].sort((a, b) => a.ordinal_position - b.ordinal_position)[0];

  return buildReplacementParams({
    database:   tableRow.database_name,
    schema:     tableRow.schema_name,
    table:      tableRow.table_name,
    column:     firstCol?.column_name || "",
    primaryKey: pkCols.join(", "),
    foreignKey: fkCols.join(", "),
  });
}
