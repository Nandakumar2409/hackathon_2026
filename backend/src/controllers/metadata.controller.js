import * as metadataService from "../services/metadata.service.js";

export async function getDataSources(_req, res) {
  const sources = await metadataService.listDataSources();
  res.json({ data: sources });
}

export async function getTables(req, res) {
  const { sourceId, search, schema, database } = req.query;
  const tables = await metadataService.listTables({
    sourceId:     sourceId ? Number(sourceId) : undefined,
    search:       search   || undefined,
    schemaName:   schema   || undefined,
    databaseName: database || undefined,
  });
  res.json({ data: tables });
}

export async function getTableById(req, res) {
  const { id } = req.params;
  const detail = await metadataService.getTableDetail(Number(id));
  if (!detail) return res.status(404).json({ error: "Table not found." });
  res.json({ data: detail });
}

export async function getColumnsByTable(req, res) {
  const { tableId } = req.params;
  const columns = await metadataService.listColumns(Number(tableId));
  res.json({ data: columns });
}

export async function getRelationshipsByTable(req, res) {
  const { tableId } = req.params;
  const rels = await metadataService.listRelationships(Number(tableId));
  res.json({ data: rels });
}

export async function triggerScanAll(_req, res) {
  // Fire-and-forget: return immediately, scan runs async
  res.json({ message: "Metadata scan initiated for all sources." });
  try { await metadataService.scanAllDataSources(); }
  catch (err) { console.error("Background scan error:", err.message); }
}

export async function triggerScanBySource(req, res) {
  const { datasourceId } = req.params;
  // Return immediately, scan continues in background
  res.json({ message: `Metadata scan initiated for source ${datasourceId}.` });
  try { await metadataService.scanDataSource(Number(datasourceId)); }
  catch (err) { console.error(`Background scan error for source ${datasourceId}:`, err.message); }
}

export async function getScanHistory(req, res) {
  const { sourceId } = req.query;
  const history = await metadataService.listScanHistory(sourceId ? Number(sourceId) : undefined);
  res.json({ data: history });
}
