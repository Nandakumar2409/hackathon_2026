/**
 * Schema Discovery Service
 *
 * When a requested table is not found in the PostgreSQL metadata_tables cache,
 * this service performs a targeted search against the warehouse information schema
 * (dialect-specific), then writes the discovered table + columns back to PostgreSQL
 * so the next request is served from cache.
 *
 * NEVER fetches the full INFORMATION_SCHEMA — always targeted by table name.
 */

import { getDataSources, upsertTable, upsertColumns } from "../repositories/metadata.repository.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }    from "./mssql.service.js";

// ── Input sanitisation ────────────────────────────────────────────────────────

function sanitizeId(name) {
  // Allow only alphanumeric + underscore: valid SQL identifier characters
  return String(name || "").replace(/[^A-Za-z0-9_]/g, "");
}

// ── Dialect query templates ───────────────────────────────────────────────────

const QUERIES = {
  snowflake: {
    searchTables: (n) => `
      SELECT TABLE_CATALOG  AS database_name,
             TABLE_SCHEMA   AS schema_name,
             TABLE_NAME     AS table_name,
             TABLE_TYPE     AS table_type,
             ROW_COUNT      AS row_count
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_NAME ILIKE '%${sanitizeId(n)}%'
        AND TABLE_TYPE IN ('BASE TABLE','VIEW')
      ORDER BY TABLE_SCHEMA, TABLE_NAME
      LIMIT 20`,

    getColumns: (schema, table) => `
      SELECT COLUMN_NAME           AS column_name,
             DATA_TYPE             AS data_type,
             IS_NULLABLE           AS is_nullable,
             ORDINAL_POSITION      AS ordinal_position,
             COLUMN_DEFAULT        AS default_value,
             CHARACTER_MAXIMUM_LENGTH AS length,
             NUMERIC_PRECISION     AS precision,
             NUMERIC_SCALE         AS scale
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = '${sanitizeId(schema)}'
        AND TABLE_NAME   = '${sanitizeId(table)}'
      ORDER BY ORDINAL_POSITION`,

    getPrimaryKeys: (schema, table) => `
      SELECT kcu.COLUMN_NAME AS column_name
      FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
      JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
        ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
       AND tc.TABLE_SCHEMA    = kcu.TABLE_SCHEMA
      WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
        AND tc.TABLE_SCHEMA  = '${sanitizeId(schema)}'
        AND tc.TABLE_NAME    = '${sanitizeId(table)}'
      ORDER BY kcu.ORDINAL_POSITION`,
  },

  mssql: {
    searchTables: (n) => `
      SELECT TABLE_CATALOG  AS database_name,
             TABLE_SCHEMA   AS schema_name,
             TABLE_NAME     AS table_name,
             TABLE_TYPE     AS table_type,
             NULL           AS row_count
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_NAME LIKE '%${sanitizeId(n)}%'
        AND TABLE_TYPE IN ('BASE TABLE','VIEW')
      ORDER BY TABLE_SCHEMA, TABLE_NAME`,

    getColumns: (schema, table) => `
      SELECT COLUMN_NAME           AS column_name,
             DATA_TYPE             AS data_type,
             IS_NULLABLE           AS is_nullable,
             ORDINAL_POSITION      AS ordinal_position,
             COLUMN_DEFAULT        AS default_value,
             CHARACTER_MAXIMUM_LENGTH AS length,
             NUMERIC_PRECISION     AS precision,
             NUMERIC_SCALE         AS scale
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = '${sanitizeId(schema)}'
        AND TABLE_NAME   = '${sanitizeId(table)}'
      ORDER BY ORDINAL_POSITION`,

    getPrimaryKeys: (schema, table) => `
      SELECT kcu.COLUMN_NAME AS column_name
      FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
      JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
        ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
       AND tc.TABLE_SCHEMA    = kcu.TABLE_SCHEMA
      WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
        AND tc.TABLE_SCHEMA  = '${sanitizeId(schema)}'
        AND tc.TABLE_NAME    = '${sanitizeId(table)}'
      ORDER BY kcu.ORDINAL_POSITION`,
  },

  oracle: {
    searchTables: (n) => `
      SELECT OWNER        AS database_name,
             OWNER        AS schema_name,
             TABLE_NAME   AS table_name,
             'BASE TABLE' AS table_type,
             NUM_ROWS     AS row_count
      FROM ALL_TABLES
      WHERE TABLE_NAME LIKE UPPER('%${sanitizeId(n)}%')
      ORDER BY OWNER, TABLE_NAME
      FETCH FIRST 20 ROWS ONLY`,

    getColumns: (schema, table) => `
      SELECT COLUMN_NAME    AS column_name,
             DATA_TYPE      AS data_type,
             NULLABLE       AS is_nullable,
             COLUMN_ID      AS ordinal_position,
             DATA_DEFAULT   AS default_value,
             CHAR_LENGTH    AS length,
             DATA_PRECISION AS precision,
             DATA_SCALE     AS scale
      FROM ALL_TAB_COLUMNS
      WHERE OWNER       = UPPER('${sanitizeId(schema)}')
        AND TABLE_NAME  = UPPER('${sanitizeId(table)}')
      ORDER BY COLUMN_ID`,

    getPrimaryKeys: (schema, table) => `
      SELECT acc.COLUMN_NAME AS column_name
      FROM ALL_CONSTRAINTS ac
      JOIN ALL_CONS_COLUMNS acc
        ON ac.CONSTRAINT_NAME = acc.CONSTRAINT_NAME
       AND ac.OWNER           = acc.OWNER
      WHERE ac.CONSTRAINT_TYPE = 'P'
        AND ac.OWNER         = UPPER('${sanitizeId(schema)}')
        AND ac.TABLE_NAME    = UPPER('${sanitizeId(table)}')
      ORDER BY acc.POSITION`,
  },

  postgres: {
    searchTables: (n) => `
      SELECT TABLE_CATALOG  AS database_name,
             TABLE_SCHEMA   AS schema_name,
             TABLE_NAME     AS table_name,
             TABLE_TYPE     AS table_type,
             NULL::BIGINT   AS row_count
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_NAME ILIKE '%${sanitizeId(n)}%'
        AND TABLE_TYPE IN ('BASE TABLE','VIEW')
        AND TABLE_SCHEMA NOT IN ('pg_catalog','information_schema')
      ORDER BY TABLE_SCHEMA, TABLE_NAME
      LIMIT 20`,

    getColumns: (schema, table) => `
      SELECT COLUMN_NAME           AS column_name,
             DATA_TYPE             AS data_type,
             IS_NULLABLE           AS is_nullable,
             ORDINAL_POSITION      AS ordinal_position,
             COLUMN_DEFAULT        AS default_value,
             CHARACTER_MAXIMUM_LENGTH AS length,
             NUMERIC_PRECISION     AS precision,
             NUMERIC_SCALE         AS scale
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = '${sanitizeId(schema)}'
        AND TABLE_NAME   = '${sanitizeId(table)}'
        AND TABLE_SCHEMA NOT IN ('pg_catalog','information_schema')
      ORDER BY ORDINAL_POSITION`,

    getPrimaryKeys: (schema, table) => `
      SELECT kcu.COLUMN_NAME AS column_name
      FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
      JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
        ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
       AND tc.TABLE_SCHEMA    = kcu.TABLE_SCHEMA
      WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
        AND tc.TABLE_SCHEMA  = '${sanitizeId(schema)}'
        AND tc.TABLE_NAME    = '${sanitizeId(table)}'
      ORDER BY kcu.ORDINAL_POSITION`,
  },
};

// ── Execute against the correct warehouse ─────────────────────────────────────

function runQuery(sql, dbType) {
  if (dbType === "snowflake") return snowflakeQuery(sql);
  if (dbType === "mssql")     return mssqlQuery(sql);
  return Promise.resolve({ ok: false, error: `Database type "${dbType}" not connected` });
}

// ── Write-back to PostgreSQL ──────────────────────────────────────────────────

async function persistToPostgres(raw, columnRows, pkColumns, dbType) {
  let dataSourceId = null;
  try {
    const sources = await getDataSources();
    const match   = sources.find(s => s.database_type === dbType);
    if (match) dataSourceId = match.id;
  } catch (_) {}

  if (!dataSourceId) return null;

  let tableId;
  try {
    tableId = await upsertTable({
      dataSourceId,
      databaseName: raw.database_name || null,
      schemaName:   raw.schema_name,
      tableName:    raw.table_name,
      tableType:    raw.table_type || "TABLE",
      rowCount:     raw.row_count != null ? Number(raw.row_count) : null,
    });
  } catch (err) {
    console.warn("[schema-discovery] upsertTable failed:", err.message);
    return null;
  }

  if (columnRows.length) {
    try {
      await upsertColumns(tableId, columnRows.map((c, i) => ({
        columnName:      c.column_name,
        dataType:        c.data_type || "VARCHAR",
        nullable:        c.is_nullable !== "NO" && c.is_nullable !== "N",
        ordinalPosition: c.ordinal_position || i + 1,
        defaultValue:    c.default_value || null,
        length:          c.length   != null ? Number(c.length)   : null,
        precision:       c.precision != null ? Number(c.precision) : null,
        scale:           c.scale    != null ? Number(c.scale)    : null,
        primaryKey:      pkColumns.has(c.column_name),
        foreignKey:      false,
        uniqueKey:       pkColumns.has(c.column_name),
      })));
    } catch (err) {
      console.warn("[schema-discovery] upsertColumns failed:", err.message);
    }
  }

  return {
    id:             tableId,
    database_name:  raw.database_name || null,
    schema_name:    raw.schema_name,
    table_name:     raw.table_name,
    table_type:     raw.table_type || "TABLE",
    row_count:      raw.row_count != null ? Number(raw.row_count) : null,
    data_source_id: dataSourceId,
    active_flag:    true,
  };
}

// ── Public: targeted table discovery ─────────────────────────────────────────

/**
 * Search the warehouse information schema for a specific table name.
 * Persists the best match (table + columns + PKs) back to PostgreSQL.
 *
 * @param {string} tableName - table name extracted from user message
 * @param {string} dbType    - "snowflake" | "mssql" | "oracle" | "postgres"
 * @returns {object|null}    - tableRow object matching metadata_tables shape, or null
 */
export async function discoverTable(tableName, dbType) {
  const safe = sanitizeId(tableName);
  if (!safe) return null;

  const q = QUERIES[dbType] || QUERIES.snowflake;
  const t0 = Date.now();

  let tableRows = [];
  try {
    const result = await runQuery(q.searchTables(safe), dbType);
    if (!result.ok || !result.rows?.length) return null;
    tableRows = result.rows;
  } catch (err) {
    console.warn(`[schema-discovery] Table search failed (${dbType}):`, err.message);
    return null;
  }

  // Score: 3 = exact or exact-plural (DIM_CUSTOMERS when searching DIM_CUSTOMER),
  //        2 = contains the search term, 1 = anything else returned by the ILIKE
  const upper = safe.toUpperCase();
  const scored = tableRows.map(r => {
    const name = (r.table_name || "").toUpperCase();
    const isExact       = name === upper;
    const isExactPlural = name === upper + "S" || name === upper + "ES";
    const score = (isExact || isExactPlural) ? 3
                : name.includes(upper)        ? 2
                : 1;
    return { row: r, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0].row;

  let columnRows = [];
  let pkColumns  = new Set();

  try {
    const colRes = await runQuery(q.getColumns(best.schema_name, best.table_name), dbType);
    if (colRes.ok) columnRows = colRes.rows || [];
  } catch (_) {}

  try {
    const pkRes = await runQuery(q.getPrimaryKeys(best.schema_name, best.table_name), dbType);
    if (pkRes.ok) pkColumns = new Set((pkRes.rows || []).map(r => r.column_name));
  } catch (_) {}

  const tableRow = await persistToPostgres(best, columnRows, pkColumns, dbType);

  if (tableRow) {
    console.log(
      `[schema-discovery] Discovered and persisted "${best.table_name}" from ${dbType}` +
      ` (${columnRows.length} cols, ${pkColumns.size} PKs) in ${Date.now() - t0}ms`
    );
    return tableRow;
  }

  // Persistence failed (data_sources has no entry for this dbType — run Metadata Scan
  // to register it).  Still return a transient row so the current query can proceed;
  // it just won't be cached in PostgreSQL for next time.
  console.warn(
    `[schema-discovery] "${best.table_name}" found in ${dbType} warehouse but could not be persisted` +
    ` — no data_source registered for "${dbType}". Run Metadata Scan to register it.`
  );
  return {
    id:             null,   // transient — not stored in PostgreSQL
    database_name:  best.database_name  || null,
    schema_name:    best.schema_name,
    table_name:     best.table_name,
    table_type:     best.table_type     || "TABLE",
    row_count:      best.row_count != null ? Number(best.row_count) : null,
    data_source_id: null,
    active_flag:    true,
    _transient:     true,   // flag so callers can warn if needed
  };
}
