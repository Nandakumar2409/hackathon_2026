import pg from "pg";
import { config } from "../config/env.js";

const pool = new pg.Pool({ connectionString: config.databaseUrl });

// ── Data Sources ─────────────────────────────────────────────────────────────

export async function getDataSources() {
  const { rows } = await pool.query(
    `SELECT id, source_name, database_type, host, database_name, schema_name,
            connection_status, last_scanned, created_on, updated_on
     FROM data_sources ORDER BY source_name`
  );
  return rows;
}

export async function getDataSourceById(id) {
  const { rows } = await pool.query(
    `SELECT * FROM data_sources WHERE id = $1`, [id]
  );
  return rows[0] || null;
}

export async function upsertDataSource({ sourceName, databaseType, host, databaseName, schemaName }) {
  const { rows } = await pool.query(
    `INSERT INTO data_sources (source_name, database_type, host, database_name, schema_name, updated_on)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (source_name) DO UPDATE SET
       database_type = EXCLUDED.database_type,
       host          = EXCLUDED.host,
       database_name = EXCLUDED.database_name,
       schema_name   = EXCLUDED.schema_name,
       updated_on    = NOW()
     RETURNING *`,
    [sourceName, databaseType, host || null, databaseName || null, schemaName || null]
  );
  return rows[0];
}

export async function updateDataSourceScanStatus(id, { connectionStatus, lastScanned }) {
  await pool.query(
    `UPDATE data_sources SET connection_status = $2, last_scanned = $3, updated_on = NOW()
     WHERE id = $1`,
    [id, connectionStatus, lastScanned || null]
  );
}

// ── Metadata Tables ──────────────────────────────────────────────────────────

export async function getTables({ sourceId, search, schemaName, databaseName, activeOnly = true } = {}) {
  const conditions = [];
  const params = [];
  let i = 1;

  if (sourceId)     { conditions.push(`data_source_id = $${i++}`); params.push(sourceId); }
  if (activeOnly)   { conditions.push(`active_flag = TRUE`); }
  if (schemaName)   { conditions.push(`schema_name = $${i++}`); params.push(schemaName); }
  if (databaseName) { conditions.push(`database_name = $${i++}`); params.push(databaseName); }
  if (search)       { conditions.push(`table_name ILIKE $${i++}`); params.push(`%${search}%`); }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT * FROM metadata_tables ${where} ORDER BY schema_name, table_name`,
    params
  );
  return rows;
}

export async function getTableById(id) {
  const { rows } = await pool.query(`SELECT * FROM metadata_tables WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function upsertTable({ dataSourceId, databaseName, schemaName, tableName, tableType, rowCount, createdOn, lastModified, businessLayer, priority }) {
  const { rows } = await pool.query(
    `INSERT INTO metadata_tables
       (data_source_id, database_name, schema_name, table_name, table_type,
        row_count, created_on, last_modified, last_scanned, business_layer, priority, active_flag)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$9,$10,TRUE)
     ON CONFLICT (data_source_id, database_name, schema_name, table_name) DO UPDATE SET
       table_type     = EXCLUDED.table_type,
       row_count      = EXCLUDED.row_count,
       created_on     = EXCLUDED.created_on,
       last_modified  = EXCLUDED.last_modified,
       last_scanned   = NOW(),
       business_layer = EXCLUDED.business_layer,
       priority       = EXCLUDED.priority,
       active_flag    = TRUE
     RETURNING id`,
    [dataSourceId, databaseName, schemaName, tableName, tableType || "TABLE",
     rowCount || null, createdOn || null, lastModified || null,
     businessLayer || null, priority ?? 50]
  );
  return rows[0].id;
}

export async function markTablesInactive(dataSourceId, activeTableKeys) {
  if (!activeTableKeys.length) {
    await pool.query(`UPDATE metadata_tables SET active_flag = FALSE WHERE data_source_id = $1`, [dataSourceId]);
    return;
  }
  // activeTableKeys: array of "database.schema.table" strings
  await pool.query(
    `UPDATE metadata_tables SET active_flag = FALSE
     WHERE data_source_id = $1
       AND CONCAT(database_name,'.',schema_name,'.',table_name) != ALL($2::text[])`,
    [dataSourceId, activeTableKeys]
  );
}

// ── Metadata Columns ─────────────────────────────────────────────────────────

export async function getColumnsByTableId(tableId) {
  const { rows } = await pool.query(
    `SELECT * FROM metadata_columns WHERE table_id = $1 ORDER BY ordinal_position`,
    [tableId]
  );
  return rows;
}

export async function upsertColumns(tableId, columns) {
  if (!columns.length) return;
  for (const col of columns) {
    await pool.query(
      `INSERT INTO metadata_columns
         (table_id, column_name, data_type, length, precision, scale, nullable,
          primary_key, foreign_key, unique_key, default_value, ordinal_position)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (table_id, column_name) DO UPDATE SET
         data_type        = EXCLUDED.data_type,
         length           = EXCLUDED.length,
         precision        = EXCLUDED.precision,
         scale            = EXCLUDED.scale,
         nullable         = EXCLUDED.nullable,
         primary_key      = EXCLUDED.primary_key,
         foreign_key      = EXCLUDED.foreign_key,
         unique_key       = EXCLUDED.unique_key,
         default_value    = EXCLUDED.default_value,
         ordinal_position = EXCLUDED.ordinal_position`,
      [tableId, col.columnName, col.dataType, col.length || null, col.precision || null,
       col.scale || null, col.nullable ?? true, col.primaryKey ?? false,
       col.foreignKey ?? false, col.uniqueKey ?? false, col.defaultValue || null,
       col.ordinalPosition ?? 1]
    );
  }
}

// ── Relationships ────────────────────────────────────────────────────────────

export async function getRelationshipsByTableId(tableId) {
  const { rows } = await pool.query(
    `SELECT r.*,
            pt.table_name AS parent_table_name, pt.schema_name AS parent_schema,
            ct.table_name AS child_table_name,  ct.schema_name AS child_schema
     FROM table_relationships r
     JOIN metadata_tables pt ON pt.id = r.parent_table_id
     JOIN metadata_tables ct ON ct.id = r.child_table_id
     WHERE r.parent_table_id = $1 OR r.child_table_id = $1`,
    [tableId]
  );
  return rows;
}

export async function upsertRelationship({ parentTableId, parentColumn, childTableId, childColumn, relationshipType }) {
  await pool.query(
    `INSERT INTO table_relationships (parent_table_id, parent_column, child_table_id, child_column, relationship_type)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (parent_table_id, parent_column, child_table_id, child_column) DO NOTHING`,
    [parentTableId, parentColumn, childTableId, childColumn, relationshipType || "foreign_key"]
  );
}

export async function deleteRelationshipsForSource(dataSourceId) {
  await pool.query(
    `DELETE FROM table_relationships
     WHERE parent_table_id IN (SELECT id FROM metadata_tables WHERE data_source_id = $1)
        OR child_table_id  IN (SELECT id FROM metadata_tables WHERE data_source_id = $1)`,
    [dataSourceId]
  );
}

// ── Scan History ─────────────────────────────────────────────────────────────

export async function createScanRecord(dataSourceId) {
  const { rows } = await pool.query(
    `INSERT INTO scan_history (data_source_id, status) VALUES ($1, 'running') RETURNING id`,
    [dataSourceId]
  );
  return rows[0].id;
}

export async function updateScanRecord(id, { status, tablesScanned, errors }) {
  await pool.query(
    `UPDATE scan_history SET scan_end = NOW(), status = $2, tables_scanned = $3, errors = $4 WHERE id = $1`,
    [id, status, tablesScanned ?? 0, errors || null]
  );
}

export async function getScanHistory(dataSourceId) {
  const { rows } = await pool.query(
    `SELECT sh.*, ds.source_name
     FROM scan_history sh
     JOIN data_sources ds ON ds.id = sh.data_source_id
     ${dataSourceId ? "WHERE sh.data_source_id = $1" : ""}
     ORDER BY sh.scan_start DESC LIMIT 100`,
    dataSourceId ? [dataSourceId] : []
  );
  return rows;
}
