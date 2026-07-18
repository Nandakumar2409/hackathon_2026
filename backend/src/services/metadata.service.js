import { config } from "../config/env.js";
import * as repo from "../repositories/metadata.repository.js";
import { discoverSnowflakeMetadata } from "../connectors/snowflake.connector.js";
import { discoverSqlServerMetadata }  from "../connectors/sqlserver.connector.js";

// ── Data Source Seeding ──────────────────────────────────────────────────────
// Seeds configured connections as data sources on startup

export async function seedConfiguredSources() {
  if (config.snowflake.account && config.snowflake.database) {
    await repo.upsertDataSource({
      sourceName:   "Snowflake",
      databaseType: "snowflake",
      host:         config.snowflake.account,
      databaseName: config.snowflake.database,
      schemaName:   config.snowflake.schema,
    });
    console.log("Metadata: Snowflake data source registered.");
  }
  if (config.mssql.host && config.mssql.database) {
    await repo.upsertDataSource({
      sourceName:   "SQL Server",
      databaseType: "mssql",
      host:         config.mssql.host,
      databaseName: config.mssql.database,
      schemaName:   config.mssql.schema,
    });
    console.log("Metadata: SQL Server data source registered.");
  }
}

// ── Metadata Query ───────────────────────────────────────────────────────────

export async function listDataSources() {
  return repo.getDataSources();
}

export async function listTables(params) {
  return repo.getTables(params);
}

export async function getTableDetail(tableId) {
  const [table, columns, relationships] = await Promise.all([
    repo.getTableById(tableId),
    repo.getColumnsByTableId(tableId),
    repo.getRelationshipsByTableId(tableId),
  ]);
  if (!table) return null;
  return { ...table, columns, relationships };
}

export async function listColumns(tableId) {
  return repo.getColumnsByTableId(tableId);
}

export async function listRelationships(tableId) {
  return repo.getRelationshipsByTableId(tableId);
}

export async function listScanHistory(dataSourceId) {
  return repo.getScanHistory(dataSourceId || null);
}

// ── Metadata Discovery ───────────────────────────────────────────────────────

export async function scanDataSource(dataSourceId) {
  const source = await repo.getDataSourceById(dataSourceId);
  if (!source) throw new Error(`Data source ${dataSourceId} not found.`);

  const scanId = await repo.createScanRecord(dataSourceId);
  console.log(`Metadata scan started: source="${source.source_name}" scanId=${scanId}`);

  let tablesScanned = 0;
  let errorMessage  = null;

  try {
    let discoveryResult;
    if (source.database_type === "snowflake") {
      discoveryResult = await discoverSnowflakeMetadata();
    } else if (source.database_type === "mssql") {
      discoveryResult = await discoverSqlServerMetadata();
    } else {
      throw new Error(`Unsupported database type: ${source.database_type}`);
    }

    // Collect all active table keys for inactive-marking
    const activeKeys = [];

    // Clear old relationships before re-discovery
    await repo.deleteRelationshipsForSource(dataSourceId);

    // Persist tables and columns
    const tableIdMap = {}; // "db.schema.table" -> id

    for (const dbGroup of discoveryResult.databases) {
      for (const table of dbGroup.tables) {
        const key = `${table.databaseName}.${table.schemaName}.${table.tableName}`;
        activeKeys.push(key);

        const tableId = await repo.upsertTable({
          dataSourceId,
          databaseName:  table.databaseName,
          schemaName:    table.schemaName,
          tableName:     table.tableName,
          tableType:     table.tableType,
          rowCount:      table.rowCount,
          createdOn:     table.createdOn,
          lastModified:  table.lastModified,
          businessLayer: table.businessLayer,
          priority:      table.priority,
        });

        tableIdMap[key] = tableId;
        await repo.upsertColumns(tableId, table.columns);
        tablesScanned++;
      }
    }

    // Mark tables no longer present as inactive
    await repo.markTablesInactive(dataSourceId, activeKeys);

    // Persist relationships
    for (const dbGroup of discoveryResult.databases) {
      for (const table of dbGroup.tables) {
        for (const rel of table.relationships || []) {
          const childKey  = `${table.databaseName}.${table.schemaName}.${table.tableName}`;
          const parentKey = `${table.databaseName}.${rel.parentSchema || table.schemaName}.${rel.parentTable}`;
          const childId   = tableIdMap[childKey];
          const parentId  = tableIdMap[parentKey];
          if (childId && parentId) {
            await repo.upsertRelationship({
              parentTableId: parentId,
              parentColumn:  rel.parentColumn,
              childTableId:  childId,
              childColumn:   rel.childColumn,
              relationshipType: "foreign_key",
            });
          }
        }
      }
    }

    await repo.updateDataSourceScanStatus(dataSourceId, {
      connectionStatus: "connected",
      lastScanned:      new Date(),
    });

    await repo.updateScanRecord(scanId, { status: "success", tablesScanned });
    console.log(`Metadata scan complete: source="${source.source_name}" tables=${tablesScanned}`);
    return { scanId, tablesScanned, status: "success" };

  } catch (err) {
    errorMessage = err.message;
    console.error(`Metadata scan failed: source="${source.source_name}" error=${err.message}`);
    await repo.updateDataSourceScanStatus(dataSourceId, { connectionStatus: "failed", lastScanned: new Date() });
    await repo.updateScanRecord(scanId, { status: "failed", tablesScanned, errors: errorMessage });
    throw err;
  }
}

export async function scanAllDataSources() {
  const sources = await repo.getDataSources();
  const results = [];
  for (const source of sources) {
    try {
      const r = await scanDataSource(source.id);
      results.push({ sourceId: source.id, sourceName: source.source_name, ...r });
    } catch (err) {
      results.push({ sourceId: source.id, sourceName: source.source_name, status: "failed", error: err.message });
    }
  }
  return results;
}

// Candidate table resolution for LLM — never exposes full repository
export async function resolveCandidateTables(searchTerm, limit = 10) {
  const tables = await repo.getTables({ search: searchTerm, activeOnly: true });
  return tables
    .sort((a, b) => b.priority - a.priority)
    .slice(0, limit)
    .map((t) => ({
      id:            t.id,
      databaseName:  t.database_name,
      schemaName:    t.schema_name,
      tableName:     t.table_name,
      businessLayer: t.business_layer,
      priority:      t.priority,
      rowCount:      t.row_count,
    }));
}
