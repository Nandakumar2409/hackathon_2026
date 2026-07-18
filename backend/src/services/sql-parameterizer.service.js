/**
 * Converts a SQL string containing physical object names into a parameterized
 * form using {{PLACEHOLDER}} tokens.  Used after an LLM generates SQL so the
 * template can be reused for different tables/columns without another LLM call.
 *
 * Strategy
 * --------
 * 1. Replace fully-qualified table references  (db.schema.table → {{DATABASE}}.{{SCHEMA}}.{{TABLE}})
 * 2. Replace two-part references               (schema.table   → {{SCHEMA}}.{{TABLE}})
 * 3. Replace bare table names                  (table           → {{TABLE}})
 * 4. Replace key column names based on metadata and validation type
 */

function esc(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripQuotes(name) {
  return String(name).replace(/["'`[\]]/g, "").trim();
}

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
 * @param {string} opts.databaseName
 * @param {string} opts.schemaName
 * @param {string} opts.tableName
 * @param {Array}  opts.columns    - metadata_columns rows (with primary_key / foreign_key flags)
 * @param {string} opts.validationType
 */
export function parameterizeSql(sql, { databaseName, schemaName, tableName, columns = [], validationType = "" } = {}) {
  if (!sql) return sql;
  let p = sql;

  // 1. Full three-part reference
  if (databaseName && schemaName && tableName) {
    for (const v of variantsOf(databaseName, schemaName, tableName)) {
      p = p.split(v).join("{{DATABASE}}.{{SCHEMA}}.{{TABLE}}");
    }
  }

  // 2. Two-part schema.table
  if (schemaName && tableName) {
    for (const v of twoPartVariants(schemaName, tableName)) {
      p = p.split(v).join("{{SCHEMA}}.{{TABLE}}");
    }
  }

  // 3. Bare table name (word boundary, not preceded by a dot)
  if (tableName) {
    const bare = new RegExp(
      `(?<![.a-zA-Z0-9_"'\`\\[])${esc(stripQuotes(tableName))}(?![a-zA-Z0-9_"'\`\\]])`,
      "gi"
    );
    p = p.replace(bare, "{{TABLE}}");
  }

  // 4. Column substitution based on validation type and column metadata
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
    // Replace the first (lowest ordinal) column that actually appears in the SQL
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
