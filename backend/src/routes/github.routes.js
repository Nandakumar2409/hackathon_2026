import { Router } from "express";
import {
  listRepositories,
  getRepository,
  saveRepository,
  testRepositoryConnection,
  deleteRepository,
  triggerScan,
  triggerRefresh,
  listFiles,
  getFileDetail,
  getMappings,
  getMappingDetail,
  getColumnTransformations,
  searchMappings,
  listTransformationTemplates,
  getTransformationTemplateStats,
} from "../controllers/github.controller.js";

export const githubRouter = Router();

// Repository management
githubRouter.get( "/repositories",              listRepositories);
githubRouter.post("/repositories",              saveRepository);
githubRouter.get( "/repositories/:id",          getRepository);
githubRouter.delete("/repositories/:id",        deleteRepository);
githubRouter.post("/repositories/:id/test",     testRepositoryConnection);
githubRouter.post("/repositories/:id/scan",     triggerScan);
githubRouter.post("/repositories/:id/refresh",  triggerRefresh);

// File explorer
githubRouter.get("/repositories/:id/files",     listFiles);
githubRouter.get("/files/:fileId",              getFileDetail);

// Transformation mappings (runtime — no GitHub scan)
githubRouter.get("/mappings",                   getMappings);
githubRouter.get("/mappings/search",            searchMappings);
githubRouter.get("/mappings/:mappingId",        getMappingDetail);
githubRouter.get("/columns",                    getColumnTransformations);

// Transformation SQL templates
githubRouter.get("/transformation-templates",           listTransformationTemplates);
githubRouter.get("/transformation-templates/stats",     getTransformationTemplateStats);
