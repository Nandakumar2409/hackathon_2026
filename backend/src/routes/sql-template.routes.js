import { Router } from "express";
import {
  getTemplates,
  getTemplateById,
  deactivateTemplate,
  activateTemplate,
  getStats,
  getValidationTypes,
} from "../controllers/sql-template.controller.js";

export const sqlTemplateRouter = Router();

sqlTemplateRouter.get("/",                          getTemplates);
sqlTemplateRouter.get("/stats",                     getStats);
sqlTemplateRouter.get("/validation-types",          getValidationTypes);
sqlTemplateRouter.get("/:id",                       getTemplateById);
sqlTemplateRouter.patch("/:id/deactivate",          deactivateTemplate);
sqlTemplateRouter.patch("/:id/activate",            activateTemplate);
