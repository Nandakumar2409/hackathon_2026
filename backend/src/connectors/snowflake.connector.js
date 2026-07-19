import snowflake from "snowflake-sdk";
import { config } from "../config/env.js";

// Business-layer classification rules — ordered by specificity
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

function openConnection() {
  const connection = snowflake.createConnection({
    ...config.snowflake,
    application: "snowflake-dq-metadata-discovery",
  });
  return new Promise((resolve, reject) =>
    connection.connect((err) => (err ? reject(err) : resolve(connection)))
  );
}

function runQuery(connection, sqlText) {
  return new Promise((resolve, reject) =>
    connection.execute({
      sqlText,
      complete(err, _stmt, rows) { err ? reject(err) : resolve(rows || []); },
    })
  );
}

function closeConnection(connection) {
  return new Promise((resolve) => connection.destroy(() => resolve()));
}

export async function discoverSnowflakeMetadata() {
  const conn = await openConnection();
  try {
    return await _discover(conn);
  } finally {
    await closeConnection(conn);
  }
}

async function _discover(conn) {
  const db = config.snowflake.database;
  const result = { databases: [] };

  // Discover schemas in the configured database
  const schemas = await runQuery(
    conn,
    `SELECT SCHEMA_NAME FROM "${db}".INFORMATION_SCHEMA.SCHEMATA
     WHERE SCHEMA_NAME NOT IN ('INFORMATION_SCHEMA') ORDER BY SCHEMA_NAME`
  );

  for (const schemaRow of schemas) {
    const schemaName = schemaRow.SCHEMA_NAME;
    const tables = [];

    // Tables and views
    const tableRows = await runQuery(
      conn,
      `SELECT TABLE_NAME, TABLE_TYPE, ROW_COUNT, CREATED, LAST_ALTERED
       FROM "${db}".INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = '${schemaName}'
         AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
       ORDER BY TABLE_NAME`
    );

    if (!tableRows.length) continue;

    // All columns for this schema in one query
    const colRows = await runQuery(
      conn,
      `SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, DATA_TYPE,
              CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE,
              IS_NULLABLE, COLUMN_DEFAULT
       FROM "${db}".INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = '${schemaName}'
       ORDER BY TABLE_NAME, ORDINAL_POSITION`
    );

    // Primary keys — KEY_COLUMN_USAGE requires OWNERSHIP/REFERENCES privilege.
    // If the role is restricted, skip silently; the AI will fall back to name heuristics.
    let pkRows = [];
    try {
      pkRows = await runQuery(
        conn,
        `SELECT c.TABLE_NAME, c.COLUMN_NAME
         FROM "${db}".INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
         JOIN "${db}".INFORMATION_SCHEMA.KEY_COLUMN_USAGE c
           ON tc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
          AND tc.TABLE_SCHEMA    = c.TABLE_SCHEMA
         WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
           AND tc.TABLE_SCHEMA    = '${schemaName}'`
      );
    } catch (e) {
      console.warn(`[Snowflake connector] PK discovery skipped for schema "${schemaName}" (insufficient privileges):`, e.message);
    }

    // Foreign keys — same privilege requirement; skip gracefully if denied
    let fkRows = [];
    try {
      fkRows = await runQuery(
        conn,
        `SELECT kcu.TABLE_NAME, kcu.COLUMN_NAME,
                rcu.TABLE_NAME AS REF_TABLE, rcu.COLUMN_NAME AS REF_COLUMN
         FROM "${db}".INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
         JOIN "${db}".INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
           ON rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
          AND rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA
         JOIN "${db}".INFORMATION_SCHEMA.KEY_COLUMN_USAGE rcu
           ON rc.UNIQUE_CONSTRAINT_NAME = rcu.CONSTRAINT_NAME
          AND rc.UNIQUE_CONSTRAINT_SCHEMA = rcu.TABLE_SCHEMA
         WHERE kcu.TABLE_SCHEMA = '${schemaName}'`
      );
    } catch (e) {
      console.warn(`[Snowflake connector] FK discovery skipped for schema "${schemaName}" (insufficient privileges):`, e.message);
    }

    // Build lookup maps
    const colsByTable = {};
    for (const c of colRows) {
      (colsByTable[c.TABLE_NAME] = colsByTable[c.TABLE_NAME] || []).push(c);
    }
    const pkSet = new Set(pkRows.map((r) => `${r.TABLE_NAME}.${r.COLUMN_NAME}`));
    const fkSet = new Set(fkRows.map((r) => `${r.TABLE_NAME}.${r.COLUMN_NAME}`));
    const fkRelations = fkRows.map((r) => ({
      childTable: r.TABLE_NAME, childColumn: r.COLUMN_NAME,
      parentTable: r.REF_TABLE, parentColumn: r.REF_COLUMN,
    }));

    for (const t of tableRows) {
      const { businessLayer, priority } = classifyTable(t.TABLE_NAME);
      const rawCols = colsByTable[t.TABLE_NAME] || [];
      const columns = rawCols.map((c) => ({
        columnName:      c.COLUMN_NAME,
        dataType:        c.DATA_TYPE,
        length:          c.CHARACTER_MAXIMUM_LENGTH || null,
        precision:       c.NUMERIC_PRECISION || null,
        scale:           c.NUMERIC_SCALE || null,
        nullable:        c.IS_NULLABLE === "YES",
        primaryKey:      pkSet.has(`${t.TABLE_NAME}.${c.COLUMN_NAME}`),
        foreignKey:      fkSet.has(`${t.TABLE_NAME}.${c.COLUMN_NAME}`),
        uniqueKey:       false,
        defaultValue:    c.COLUMN_DEFAULT || null,
        ordinalPosition: c.ORDINAL_POSITION,
      }));

      tables.push({
        databaseName:  db,
        schemaName,
        tableName:     t.TABLE_NAME,
        tableType:     t.TABLE_TYPE === "BASE TABLE" ? "TABLE" : "VIEW",
        rowCount:      t.ROW_COUNT != null ? Number(t.ROW_COUNT) : null,
        createdOn:     t.CREATED ? new Date(t.CREATED) : null,
        lastModified:  t.LAST_ALTERED ? new Date(t.LAST_ALTERED) : null,
        businessLayer,
        priority,
        columns,
        relationships: fkRelations.filter((r) => r.childTable === t.TABLE_NAME),
      });
    }

    if (tables.length) {
      result.databases.push({ databaseName: db, schemaName, tables });
    }
  }

  return result;
}
