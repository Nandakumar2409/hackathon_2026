import { Router } from "express";
import {
  getStats,
  getTypes,
  getTemplateById,
  getPromptsForTemplate,
} from "../controllers/cache.controller.js";

export const cacheRouter = Router();

cacheRouter.get("/stats",           getStats);
cacheRouter.get("/types",           getTypes);
cacheRouter.get("/template/:id",    getTemplateById);
cacheRouter.get("/prompts",         getPromptsForTemplate);
