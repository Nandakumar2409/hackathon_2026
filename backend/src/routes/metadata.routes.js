import { Router } from "express";
import {
  getDataSources,
  getTables,
  getTableById,
  getColumnsByTable,
  getRelationshipsByTable,
  triggerScanAll,
  triggerScanBySource,
  getScanHistory,
  getScanLog,
  getRecentScans,
  getRepositoryStatus,
  previewTable,
  getDatasourceCapabilities,
} from "../controllers/metadata.controller.js";

export const metadataRouter = Router();

metadataRouter.get("/datasources",                  getDataSources);
metadataRouter.get("/tables",                       getTables);
metadataRouter.get("/tables/:id",                   getTableById);
metadataRouter.get("/columns/:tableId",             getColumnsByTable);
metadataRouter.get("/relationships/:tableId",       getRelationshipsByTable);
metadataRouter.post("/scan",                        triggerScanAll);
metadataRouter.post("/scan/:datasourceId",          triggerScanBySource);
metadataRouter.get("/scan-history",                 getScanHistory);
metadataRouter.get("/scan-log/:scanId",             getScanLog);
metadataRouter.get("/recent-scans",                 getRecentScans);
metadataRouter.get("/repository-status",            getRepositoryStatus);
metadataRouter.get("/tables/:id/preview",           previewTable);
metadataRouter.get("/datasources/:id/capabilities", getDatasourceCapabilities);
