import sql from "mssql";
import { config } from "../config/env.js";

const LAYER_RULES = [
  { pattern: /^DIM_/i,  layer: "Dimension",   priority: 100 },
  { pattern: /^FACT_/i, layer: "Fact",        priority: 90  },
  { pattern: /^ODS_/i,  layer: "ODS",         priority: 60  },
  { pattern: /^STG_/i,  layer: "Staging",     priority: 40  },
  { pattern: /^RAW_/i,  layer: "Raw",         priority: 20  },
];

function classifyTable(tableName) {
  for (const rule of LAYER_RULES) {
    if (rule.pattern.test(tableName)) return { businessLayer: rule.layer, priority: rule.priority };
  }
  return { businessLayer: "Operational", priority: 80 };
}

async function getPool() {
  return sql.connect({
    server:   config.mssql.host,
    port:     Number(config.mssql.port),
    database: config.mssql.database,
    user:     config.mssql.username,
    password: config.mssql.password,
    options: {
      encrypt:               config.mssql.encrypt,
      trustServerCertificate: config.mssql.trustServerCertificate,
      enableArithAbort:      true,
    },
    pool: { max: 5, min: 0, idleTimeoutMillis: 30000 },
  });
}

async function query(pool, sqlText) {
  const result = await pool.request().query(sqlText);
  return result.recordset || [];
}

export async function discoverSqlServerMetadata() {
  const pool = await getPool();
  try {
    return await _discover(pool);
  } finally {
    await pool.close();
  }
}

async function _discover(pool) {
  const db = config.mssql.database;

  // Schemas
  const schemaRows = await query(pool,
    `SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA
     WHERE SCHEMA_NAME NOT IN ('sys','INFORMATION_SCHEMA','guest','db_owner',
       'db_accessadmin','db_securityadmin','db_ddladmin','db_backupoperator',
       'db_datareader','db_datawriter','db_denydatareader','db_denydatawriter')
     ORDER BY SCHEMA_NAME`
  );

  // All tables
  const tableRows = await query(pool,
    `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_TYPE IN ('BASE TABLE','VIEW') ORDER BY TABLE_SCHEMA, TABLE_NAME`
  );

  // All columns
  const colRows = await query(pool,
    `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, DATA_TYPE,
            CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE,
            IS_NULLABLE, COLUMN_DEFAULT
     FROM INFORMATION_SCHEMA.COLUMNS ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`
  );

  // Primary keys
  const pkRows = await query(pool,
    `SELECT tc.TABLE_SCHEMA, tc.TABLE_NAME, kcu.COLUMN_NAME
     FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
     JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
       ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
      AND tc.TABLE_SCHEMA    = kcu.TABLE_SCHEMA
     WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'`
  );

  // Foreign keys — requires VIEW DEFINITION; skip gracefully if denied
  let fkRows = [];
  try {
    fkRows = await query(pool,
      `SELECT
         OBJECT_SCHEMA_NAME(fk.parent_object_id)     AS child_schema,
         OBJECT_NAME(fk.parent_object_id)             AS child_table,
         COL_NAME(fkc.parent_object_id, fkc.parent_column_id)     AS child_column,
         OBJECT_SCHEMA_NAME(fk.referenced_object_id) AS parent_schema,
         OBJECT_NAME(fk.referenced_object_id)         AS parent_table,
         COL_NAME(fkc.referenced_object_id, fkc.referenced_column_id) AS parent_column
       FROM sys.foreign_keys fk
       JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id`
    );
  } catch (e) {
    console.warn("[SQL Server connector] FK discovery skipped (insufficient permissions):", e.message);
  }

  // Row counts via sys.partitions — requires db_datareader or higher; skip if denied
  let rowCountRows = [];
  try {
    rowCountRows = await query(pool,
      `SELECT s.name AS schema_name, t.name AS table_name, SUM(p.rows) AS row_count
       FROM sys.tables t
       JOIN sys.schemas s ON t.schema_id = s.schema_id
       JOIN sys.partitions p ON t.object_id = p.object_id
       WHERE p.index_id IN (0, 1)
       GROUP BY s.name, t.name`
    );
  } catch (e) {
    console.warn("[SQL Server connector] Row count discovery skipped (insufficient permissions):", e.message);
  }

  // Build lookup maps
  const colsByKey   = {};
  const pkSet       = new Set();
  const fkSet       = new Set();
  const rowCountMap = {};

  for (const c of colRows) {
    const key = `${c.TABLE_SCHEMA}.${c.TABLE_NAME}`;
    (colsByKey[key] = colsByKey[key] || []).push(c);
  }
  for (const r of pkRows)       pkSet.add(`${r.TABLE_SCHEMA}.${r.TABLE_NAME}.${r.COLUMN_NAME}`);
  for (const r of fkRows)       fkSet.add(`${r.child_schema}.${r.child_table}.${r.child_column}`);
  for (const r of rowCountRows) rowCountMap[`${r.schema_name}.${r.table_name}`] = Number(r.row_count);

  const fkRelations = fkRows.map((r) => ({
    childSchema: r.child_schema, childTable: r.child_table, childColumn: r.child_column,
    parentSchema: r.parent_schema, parentTable: r.parent_table, parentColumn: r.parent_column,
  }));

  // Group by schema
  const schemaMap = {};
  for (const t of tableRows) {
    const key = `${db}.${t.TABLE_SCHEMA}`;
    if (!schemaMap[key]) schemaMap[key] = { databaseName: db, schemaName: t.TABLE_SCHEMA, tables: [] };

    const tableKey  = `${t.TABLE_SCHEMA}.${t.TABLE_NAME}`;
    const rawCols   = colsByKey[tableKey] || [];
    const { businessLayer, priority } = classifyTable(t.TABLE_NAME);

    const columns = rawCols.map((c) => ({
      columnName:      c.COLUMN_NAME,
      dataType:        c.DATA_TYPE,
      length:          c.CHARACTER_MAXIMUM_LENGTH || null,
      precision:       c.NUMERIC_PRECISION || null,
      scale:           c.NUMERIC_SCALE || null,
      nullable:        c.IS_NULLABLE === "YES",
      primaryKey:      pkSet.has(`${t.TABLE_SCHEMA}.${t.TABLE_NAME}.${c.COLUMN_NAME}`),
      foreignKey:      fkSet.has(`${t.TABLE_SCHEMA}.${t.TABLE_NAME}.${c.COLUMN_NAME}`),
      uniqueKey:       false,
      defaultValue:    c.COLUMN_DEFAULT || null,
      ordinalPosition: c.ORDINAL_POSITION,
    }));

    schemaMap[key].tables.push({
      databaseName: db,
      schemaName:   t.TABLE_SCHEMA,
      tableName:    t.TABLE_NAME,
      tableType:    t.TABLE_TYPE === "BASE TABLE" ? "TABLE" : "VIEW",
      rowCount:     rowCountMap[tableKey] || null,
      createdOn:    null,
      lastModified: null,
      businessLayer,
      priority,
      columns,
      relationships: fkRelations.filter(
        (r) => r.childSchema === t.TABLE_SCHEMA && r.childTable === t.TABLE_NAME
      ),
    });
  }

  return { databases: Object.values(schemaMap) };
}
