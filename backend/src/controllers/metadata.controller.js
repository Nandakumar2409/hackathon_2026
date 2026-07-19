import * as metadataService from "../services/metadata.service.js";
import { getDataSourceById, getTableById as getTableRow } from "../repositories/metadata.repository.js";
import { executeReadOnlyQuery as snowflakeQuery } from "../services/snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }    from "../services/mssql.service.js";
import { pool as _pool } from "../repositories/db.js";
import * as activityLog from "../services/activity-log.service.js";

export async function getDataSources(_req, res, next) {
  try {
    const sources = await metadataService.listDataSources();
    res.json({ data: sources });
  } catch (err) { next(err); }
}

export async function getTables(req, res, next) {
  try {
    const { sourceId, search, schema, database } = req.query;
    const tables = await metadataService.listTables({
      sourceId:     sourceId ? Number(sourceId) : undefined,
      search:       search   || undefined,
      schemaName:   schema   || undefined,
      databaseName: database || undefined,
    });
    res.json({ data: tables });
  } catch (err) { next(err); }
}

export async function getTableById(req, res, next) {
  try {
    const { id } = req.params;
    const detail = await metadataService.getTableDetail(Number(id));
    if (!detail) return res.status(404).json({ error: "Table not found." });
    res.json({ data: detail });
  } catch (err) { next(err); }
}

export async function getColumnsByTable(req, res, next) {
  try {
    const { tableId } = req.params;
    const columns = await metadataService.listColumns(Number(tableId));
    res.json({ data: columns });
  } catch (err) { next(err); }
}

export async function getRelationshipsByTable(req, res, next) {
  try {
    const { tableId } = req.params;
    const rels = await metadataService.listRelationships(Number(tableId));
    res.json({ data: rels });
  } catch (err) { next(err); }
}

export async function triggerScanAll(req, res, next) {
  try {
    const sources = await metadataService.listDataSources();
    const started = [];
    for (const src of sources) {
      try {
        const { scanId } = await metadataService.scanDataSource(src.id);
        started.push({ sourceId: src.id, sourceName: src.source_name, scanId });
      } catch (err) {
        started.push({ sourceId: src.id, sourceName: src.source_name, error: err.message });
      }
    }
    res.json({ message: `Metadata scan initiated for ${started.length} source(s).`, started });
  } catch (err) { next(err); }
}

export async function triggerScanBySource(req, res, next) {
  try {
    const { datasourceId } = req.params;
    const source = await getDataSourceById(Number(datasourceId));
    if (!source) return res.status(404).json({ error: `Data source ${datasourceId} not found.` });

    // Create the run object keyed to the client-provided runId so that log()
    // calls from the background scan route to the correct run in the store.
    const runId = req.headers["x-activity-run-id"];
    if (runId) activityLog.createRun(`Metadata Discovery — ${source.source_name}`, runId);

    const { scanId } = await metadataService.scanDataSource(Number(datasourceId));
    res.json({
      message: `Metadata scan initiated for ${source.source_name}.`,
      scanId,
    });
  } catch (err) { next(err); }
}

export async function getScanHistory(req, res, next) {
  try {
    const { sourceId } = req.query;
    const history = await metadataService.listScanHistory(sourceId ? Number(sourceId) : undefined);
    res.json({ data: history });
  } catch (err) { next(err); }
}

// ── Discovery Log ─────────────────────────────────────────────────────────────

export function getScanLog(req, res, next) {
  try {
    const { scanId } = req.params;
    const log = metadataService.getDiscoveryLog(scanId);
    if (!log) return res.status(404).json({ error: `No discovery log found for scan ${scanId}.` });
    res.json({ data: log });
  } catch (err) { next(err); }
}

export function getRecentScans(req, res, next) {
  try {
    res.json({ data: metadataService.listRecentScans() });
  } catch (err) { next(err); }
}

// ── Repository Status ─────────────────────────────────────────────────────────

export async function getRepositoryStatus(_req, res, next) {
  try {
    const { rows } = await _pool.query(`
      SELECT
        ds.id             AS source_id,
        ds.source_name,
        ds.database_type,
        ds.host,
        ds.database_name,
        ds.schema_name,
        ds.connection_status,
        ds.last_scanned,
        COUNT(mt.id)      AS total_tables,
        COUNT(mt.id) FILTER (WHERE mt.active_flag = TRUE) AS active_tables,
        COUNT(DISTINCT mt.schema_name)                    AS schemas,
        MAX(mt.last_scanned)                              AS last_table_scan
      FROM data_sources ds
      LEFT JOIN metadata_tables mt ON mt.data_source_id = ds.id
      GROUP BY ds.id, ds.source_name, ds.database_type, ds.host,
               ds.database_name, ds.schema_name, ds.connection_status, ds.last_scanned
      ORDER BY ds.source_name
    `);

    const { rows: colRows } = await _pool.query(`
      SELECT
        mt.data_source_id,
        COUNT(mc.id) AS total_columns
      FROM metadata_columns mc
      JOIN metadata_tables mt ON mt.id = mc.table_id
      GROUP BY mt.data_source_id
    `);

    const { rows: relRows } = await _pool.query(`
      SELECT
        mt.data_source_id,
        COUNT(tr.id) AS total_relationships
      FROM table_relationships tr
      JOIN metadata_tables mt ON mt.id = tr.parent_table_id
      GROUP BY mt.data_source_id
    `);

    const colMap = Object.fromEntries(colRows.map(r => [r.data_source_id, Number(r.total_columns)]));
    const relMap = Object.fromEntries(relRows.map(r => [r.data_source_id, Number(r.total_relationships)]));

    const sources = rows.map(r => ({
      sourceId:          r.source_id,
      sourceName:        r.source_name,
      databaseType:      r.database_type,
      host:              r.host,
      databaseName:      r.database_name,
      schemaName:        r.schema_name,
      connectionStatus:  r.connection_status,
      lastScanned:       r.last_scanned,
      totalTables:       Number(r.total_tables),
      activeTables:      Number(r.active_tables),
      schemas:           Number(r.schemas),
      totalColumns:      colMap[r.source_id] || 0,
      totalRelationships: relMap[r.source_id] || 0,
    }));

    const totals = {
      totalSources:        sources.length,
      connectedSources:    sources.filter(s => s.connectionStatus === "connected").length,
      totalTables:         sources.reduce((n, s) => n + s.activeTables, 0),
      totalColumns:        sources.reduce((n, s) => n + s.totalColumns, 0),
      totalRelationships:  sources.reduce((n, s) => n + s.totalRelationships, 0),
    };

    res.json({ data: { sources, totals } });
  } catch (err) { next(err); }
}

// ── Table data preview (first 50 rows) ───────────────────────────────────────

export async function previewTable(req, res, next) {
  try {
    const detail = await metadataService.getTableDetail(Number(req.params.id));
    if (!detail) return res.status(404).json({ error: "Table not found." });

    const source = await getDataSourceById(detail.data_source_id);
    if (!source || source.connection_status !== "connected") {
      return res.json({ data: { rows: [], columns: [], message: "Data source not connected." } });
    }

    const { database_name, schema_name, table_name } = detail;
    let result;
    if (source.database_type === "mssql") {
      result = await mssqlQuery(
        `SELECT TOP 50 * FROM [${database_name}].[${schema_name}].[${table_name}]`
      );
    } else {
      result = await snowflakeQuery(
        `SELECT * FROM "${database_name}"."${schema_name}"."${table_name}" LIMIT 50`
      );
    }

    const cols = result.rows.length > 0 ? Object.keys(result.rows[0]) : [];
    return res.json({ data: { rows: result.rows, columns: cols } });
  } catch (err) { next(err); }
}

// ── Data source validation capabilities ──────────────────────────────────────

export async function getDatasourceCapabilities(req, res, next) {
  try {
    const source = await getDataSourceById(Number(req.params.id));
    if (!source) return res.status(404).json({ error: "Data source not found." });

    const { rows } = await _pool.query(
      `SELECT validation_type,
              COUNT(*)             AS template_count,
              MAX(last_used)       AS last_used,
              SUM(usage_count)     AS total_hits
       FROM validation_sql_templates
       WHERE database_type = $1 AND active_flag = TRUE
       GROUP BY validation_type
       ORDER BY validation_type`,
      [source.database_type]
    );

    const ALL_TYPES = [
      "Duplicate Check","Null Check","Record Count","Primary Key Check",
      "Foreign Key Check","Referential Integrity","Data Type Check","Transformation Check",
      "CDC Check","Incremental Load Check","Lookup Check","Aggregation Check",
      "DDL Check","Schema Check",
    ];

    const byType = Object.fromEntries(rows.map((r) => [r.validation_type, r]));
    const capabilities = ALL_TYPES.map((t) => ({
      validation_type:  t,
      templates:        Number(byType[t]?.template_count || 0),
      last_used:        byType[t]?.last_used || null,
      total_hits:       Number(byType[t]?.total_hits || 0),
      available:        (byType[t]?.template_count || 0) > 0,
    }));

    res.json({ data: capabilities });
  } catch (err) { next(err); }
}
