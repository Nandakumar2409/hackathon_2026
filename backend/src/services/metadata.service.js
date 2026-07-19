import { config } from "../config/env.js";
import * as repo from "../repositories/metadata.repository.js";
import { discoverSnowflakeMetadata } from "../connectors/snowflake.connector.js";
import { discoverSqlServerMetadata }  from "../connectors/sqlserver.connector.js";
import * as activityLog from "./activity-log.service.js";

// ── Discovery Log (in-memory, keyed by scanId) ───────────────────────────────

const _logs = new Map();   // scanId -> { entries: [...], status: "running"|"done"|"failed", scanId }
const MAX_STORED_SCANS = 30;

function _initLog(scanId, sourceName, sourceType) {
  if (_logs.size >= MAX_STORED_SCANS) {
    const oldest = _logs.keys().next().value;
    _logs.delete(oldest);
  }
  _logs.set(scanId, { scanId, sourceName, sourceType, status: "running", entries: [] });
}

function _log(scanId, type, message, meta = {}) {
  const rec = _logs.get(scanId);
  if (!rec) return;
  rec.entries.push({ ts: new Date().toISOString(), type, message, ...meta });
}

export function getDiscoveryLog(scanId) {
  return _logs.get(Number(scanId)) || null;
}

export function listRecentScans() {
  return [..._logs.values()].reverse().slice(0, 10).map(r => ({
    scanId:     r.scanId,
    sourceName: r.sourceName,
    sourceType: r.sourceType,
    status:     r.status,
    startedAt:  r.entries[0]?.ts || null,
    steps:      r.entries.length,
  }));
}

// ── Data Source Seeding ──────────────────────────────────────────────────────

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

// Starts scan record immediately, fires the actual scan async, returns scanId right away.
export async function scanDataSource(dataSourceId) {
  const source = await repo.getDataSourceById(dataSourceId);
  if (!source) throw new Error(`Data source ${dataSourceId} not found.`);

  const scanId = await repo.createScanRecord(dataSourceId);
  _initLog(scanId, source.source_name, source.database_type);
  _log(scanId, "step",    `Scan initiated for ${source.source_name}`, { step: 1, total: 10 });
  _log(scanId, "info",    `Source type: ${source.database_type.toUpperCase()} · Database: ${source.database_name || "n/a"}`);

  // Fire the actual scan in the background — do not await.
  // runInContext preserves the AsyncLocalStorage run ID across the async boundary.
  const backgroundRunId = activityLog.currentRunId();
  const doScan = () => _runScan(source, dataSourceId, scanId).catch(err => {
    console.error(`Unhandled background scan error (scanId=${scanId}): ${err.message}`);
  });
  if (backgroundRunId) {
    activityLog.runInContext(backgroundRunId, doScan);
  } else {
    doScan();
  }

  return { scanId, sourceName: source.source_name };
}

async function _runScan(source, dataSourceId, scanId) {
  let tablesScanned = 0;
  let errorMessage  = null;

  try {
    // Step 2: Check connectivity
    _log(scanId, "step", `Verifying connectivity to ${source.source_name}`, { step: 2, total: 10 });
    _log(scanId, "info", `Host: ${source.host || "n/a"} · Schema: ${source.schema_name || "PUBLIC"}`);
    activityLog.log("db", `Connecting to ${source.source_name} (${source.database_type.toUpperCase()})`, { host: source.host || "n/a", database: source.database_name || "n/a", schema: source.schema_name || "PUBLIC" }, 10);

    // Step 3: Run connector
    _log(scanId, "step", `Running metadata discovery connector`, { step: 3, total: 10 });
    activityLog.log("db", `Querying INFORMATION_SCHEMA — tables, columns, foreign keys`, null, 20);
    let discoveryResult;
    if (source.database_type === "snowflake") {
      _log(scanId, "info", `Querying INFORMATION_SCHEMA.TABLES, COLUMNS, KEY_COLUMN_USAGE in Snowflake`);
      discoveryResult = await discoverSnowflakeMetadata();
    } else if (source.database_type === "mssql") {
      _log(scanId, "info", `Querying INFORMATION_SCHEMA.TABLES, COLUMNS, KEY_COLUMN_USAGE in SQL Server`);
      discoveryResult = await discoverSqlServerMetadata();
    } else {
      throw new Error(`Unsupported database type: ${source.database_type}`);
    }

    // Step 4: Summarise discovery result
    const totalTables = discoveryResult.databases.reduce((n, db) => n + db.tables.length, 0);
    const dbCount     = discoveryResult.databases.length;
    _log(scanId, "success", `Connector returned ${totalTables} table(s) across ${dbCount} database group(s)`, { cacheIndicator: "Fresh Scan Required" });
    _log(scanId, "step", `Processing discovered tables`, { step: 4, total: 10 });
    activityLog.log("success", `Found ${totalTables} table(s) across ${dbCount} database group(s)`, { databases: dbCount, tables: totalTables }, 30);

    // Step 5: Clear old relationships
    _log(scanId, "step", `Clearing stale relationship records from repository`, { step: 5, total: 10 });
    activityLog.log("db", "Clearing stale foreign-key relationships from repository", null, 35);
    await repo.deleteRelationshipsForSource(dataSourceId);
    _log(scanId, "info", `Stale relationships removed — repository ready for new data`);

    // Step 6: Persist tables and columns
    _log(scanId, "step", `Persisting tables and columns to PostgreSQL repository`, { step: 6, total: 10 });
    activityLog.log("db", `Saving ${totalTables} table(s) and their columns to the metadata repository`, null, 40);
    const activeKeys = [];
    const tableIdMap = {};

    for (const dbGroup of discoveryResult.databases) {
      const dbLabel = dbGroup.databaseName || source.database_name || "?";
      _log(scanId, "info", `Processing database: ${dbLabel} — ${dbGroup.tables.length} table(s)`);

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

    _log(scanId, "success", `${tablesScanned} table(s) upserted into metadata_tables`, { cacheIndicator: "Repository Updated" });
    activityLog.log("success", `${tablesScanned} table(s) saved to repository`, null, 70);

    // Step 7: Mark inactive
    _log(scanId, "step", `Marking tables no longer present as inactive`, { step: 7, total: 10 });
    await repo.markTablesInactive(dataSourceId, activeKeys);
    _log(scanId, "info", `Tables removed from source are now flagged inactive in repository`);

    // Step 8: Persist relationships
    _log(scanId, "step", `Discovering and storing foreign key relationships`, { step: 8, total: 10 });
    activityLog.log("db", "Storing foreign-key relationships", null, 80);
    let relCount = 0;
    for (const dbGroup of discoveryResult.databases) {
      for (const table of dbGroup.tables) {
        for (const rel of table.relationships || []) {
          const childKey  = `${table.databaseName}.${table.schemaName}.${table.tableName}`;
          const parentKey = `${table.databaseName}.${rel.parentSchema || table.schemaName}.${rel.parentTable}`;
          const childId   = tableIdMap[childKey];
          const parentId  = tableIdMap[parentKey];
          if (childId && parentId) {
            await repo.upsertRelationship({
              parentTableId:    parentId,
              parentColumn:     rel.parentColumn,
              childTableId:     childId,
              childColumn:      rel.childColumn,
              relationshipType: "foreign_key",
            });
            relCount++;
          }
        }
      }
    }
    _log(scanId, "info", `${relCount} foreign key relationship(s) stored`);
    activityLog.log("success", `${relCount} foreign-key relationship(s) stored`, null, 90);

    // Step 9: Update source status
    _log(scanId, "step", `Updating data source connection status`, { step: 9, total: 10 });
    await repo.updateDataSourceScanStatus(dataSourceId, {
      connectionStatus: "connected",
      lastScanned:      new Date(),
    });
    _log(scanId, "info", `Source status set to: connected`);

    // Step 10: Finalise scan record
    _log(scanId, "step", `Finalising scan record`, { step: 10, total: 10 });
    await repo.updateScanRecord(scanId, { status: "success", tablesScanned });

    const rec = _logs.get(scanId);
    if (rec) rec.status = "done";

    _log(scanId, "success",
      `Scan complete — ${tablesScanned} table(s) loaded, ${relCount} relationship(s) stored`,
      { cacheIndicator: "Repository Already Up-to-Date" }
    );
    activityLog.log("success", `Metadata discovery complete — ${tablesScanned} table(s), ${relCount} relationship(s)`, null, 100);
    activityLog.completeRun({ tables: tablesScanned, relationships: relCount, source: source.source_name });
    console.log(`Metadata scan complete: source="${source.source_name}" tables=${tablesScanned} scanId=${scanId}`);

  } catch (err) {
    errorMessage = err.message;
    const rec = _logs.get(scanId);
    if (rec) rec.status = "failed";

    _log(scanId, "error", `Scan failed: ${err.message}`);
    _log(scanId, "warning", `Check database credentials, network access, and firewall rules`);
    activityLog.log("error", `Metadata discovery failed: ${err.message}`);
    activityLog.failRun(err, "Verify database credentials, network connectivity, and firewall rules, then retry.");

    console.error(`Metadata scan failed: source="${source.source_name}" scanId=${scanId} error=${err.message}`);
    try {
      await repo.updateDataSourceScanStatus(dataSourceId, { connectionStatus: "failed", lastScanned: new Date() });
      await repo.updateScanRecord(scanId, { status: "failed", tablesScanned, errors: errorMessage });
    } catch (dbErr) {
      console.error("Failed to update scan record after error:", dbErr.message);
    }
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
