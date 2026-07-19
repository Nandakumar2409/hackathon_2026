/**
 * Converts a SQL string containing physical object names into a parameterized
 * form using {{PLACEHOLDER}} tokens.  Used after an LLM generates SQL so the
 * template can be reused for different tables/columns without another LLM call.
 *
 * Strategy (in order — first match wins at each level):
 *  1. Replace three-part references  db.schema.table → {{DATABASE}}.{{SCHEMA}}.{{TABLE}}
 *  2. Replace two-part references    schema.table    → {{SCHEMA}}.{{TABLE}}
 *  3. Wildcard qualified catch-all   ?.?.table or ?.table  (handles case/name mismatch)
 *  4. Replace bare table name        table           → {{TABLE}}
 *  5. Replace key column names based on metadata and validation type
 *
 * Steps 1-4 are case-insensitive. Steps 1-2 require caller to supply the
 * database/schema that appear in the SQL (extract from the SQL itself, not from
 * config defaults which may differ in case or value).
 */

function esc(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripQuotes(name) {
  return String(name).replace(/["'`[\]]/g, "").trim();
}

/** Quoted variants of a three-part reference. */
function variantsOf(db, schema, table) {
  const d = stripQuotes(db);
  const s = stripQuotes(schema);
  const t = stripQuotes(table);
  return [
    `"${d}"."${s}"."${t}"`,
    `[${d}].[${s}].[${t}]`,
    `\`${d}\`.\`${s}\`.\`${t}\``,
    `${d}.${s}.${t}`,
  ];
}

/** Quoted variants of a two-part reference. */
function twoPartVariants(schema, table) {
  const s = stripQuotes(schema);
  const t = stripQuotes(table);
  return [
    `"${s}"."${t}"`,
    `[${s}].[${t}]`,
    `\`${s}\`.\`${t}\``,
    `${s}.${t}`,
  ];
}

/**
 * Replace column occurrences, respecting word boundaries.
 * Avoids replacing inside a dotted qualifier (e.g. table.column) by
 * requiring a non-dot, non-alpha char before the name.
 */
function replaceColumn(sql, columnName, placeholder) {
  if (!columnName) return sql;
  const re = new RegExp(
    `(?<![.a-zA-Z0-9_"'\`\\[])${esc(stripQuotes(columnName))}(?![a-zA-Z0-9_"'\`\\]])`,
    "gi"
  );
  return sql.replace(re, placeholder);
}

/**
 * Returns a parameterized copy of `sql`.
 *
 * @param {string} sql             - original SQL to parameterize
 * @param {object} opts
 * @param {string} opts.databaseName - actual database name used in the SQL (not just config default)
 * @param {string} opts.schemaName   - actual schema name used in the SQL (not just config default)
 * @param {string} opts.tableName    - bare table name (no qualifiers)
 * @param {Array}  opts.columns      - metadata_columns rows (with primary_key / foreign_key flags)
 * @param {string} opts.validationType
 */
export function parameterizeSql(sql, { databaseName, schemaName, tableName, columns = [], validationType = "" } = {}) {
  if (!sql || !tableName) return sql;
  let p = sql;
  const t = esc(stripQuotes(tableName));

  // ── Steps 1 & 2: exact qualified replacement (case-insensitive) ──────────────

  if (databaseName && schemaName) {
    for (const v of variantsOf(databaseName, schemaName, tableName)) {
      p = p.replace(new RegExp(esc(v), "gi"), "{{DATABASE}}.{{SCHEMA}}.{{TABLE}}");
    }
  }

  if (schemaName) {
    for (const v of twoPartVariants(schemaName, tableName)) {
      p = p.replace(new RegExp(esc(v), "gi"), "{{SCHEMA}}.{{TABLE}}");
    }
  }

  // ── Step 3: wildcard qualified catch-all ─────────────────────────────────────
  // Handles cases where the schema/db in the SQL don't match the supplied names
  // (different case, different environment, etc.).
  // Pattern: optional-quote WORD optional-quote DOT ... TABLENAME
  // We only replace when the table name is still present as a qualified reference.
  const qualifiedThree = new RegExp(
    `["'\`\\[]?\\w+["'\`\\]]?\\.["'\`\\[]?\\w+["'\`\\]]?\\.["'\`\\[]?${t}["'\`\\]]?(?![a-zA-Z0-9_])`,
    "gi"
  );
  p = p.replace(qualifiedThree, "{{DATABASE}}.{{SCHEMA}}.{{TABLE}}");

  const qualifiedTwo = new RegExp(
    `["'\`\\[]?\\w+["'\`\\]]?\\.["'\`\\[]?${t}["'\`\\]]?(?![a-zA-Z0-9_])`,
    "gi"
  );
  p = p.replace(qualifiedTwo, "{{SCHEMA}}.{{TABLE}}");

  // ── Step 4: bare table name ───────────────────────────────────────────────────
  // Only matches when not preceded by a dot (prevents partial replacement inside
  // a qualified ref that survived all prior steps — unlikely but safe).
  const bare = new RegExp(
    `(?<![.a-zA-Z0-9_"'\`\\[])${t}(?![a-zA-Z0-9_"'\`\\]])`,
    "gi"
  );
  p = p.replace(bare, "{{TABLE}}");

  // ── Step 5: column substitution ──────────────────────────────────────────────
  const lv = validationType.toLowerCase();

  const pkCols = columns.filter((c) => c.primary_key || c.primaryKey);
  const fkCols = columns.filter((c) => c.foreign_key  || c.foreignKey);

  if (pkCols.length && (lv.includes("pk") || lv.includes("primary") || lv.includes("duplicate") || lv.includes("unique"))) {
    for (const col of pkCols) {
      p = replaceColumn(p, col.column_name || col.columnName, "{{PRIMARY_KEY}}");
    }
  } else if (fkCols.length && (lv.includes("fk") || lv.includes("foreign") || lv.includes("referential"))) {
    for (const col of fkCols) {
      p = replaceColumn(p, col.column_name || col.columnName, "{{FOREIGN_KEY}}");
    }
  } else if (columns.length) {
    const sorted = [...columns].sort((a, b) => (a.ordinal_position ?? 0) - (b.ordinal_position ?? 0));
    for (const col of sorted) {
      const colName = col.column_name || col.columnName;
      const re = new RegExp(`(?<![.a-zA-Z0-9_"'\`\\[])${esc(stripQuotes(colName))}(?![a-zA-Z0-9_"'\`\\]])`, "i");
      if (re.test(p)) {
        p = replaceColumn(p, colName, "{{COLUMN}}");
        break;
      }
    }
  }

  return p;
}

/**
 * Returns true if the SQL was actually parameterized (at least one placeholder inserted).
 */
export function isParameterized(paramSql) {
  return /\{\{[A-Z_]+\}\}/.test(paramSql);
}
