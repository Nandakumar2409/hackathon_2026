import { Router } from "express";
import {
  submitBatch,
  getBatchStatus,
  listBatches,
  exportBatch,
} from "../controllers/execution.controller.js";

export const executionRouter = Router();
executionRouter.post("/",                       submitBatch);
executionRouter.get("/",                        listBatches);
executionRouter.get("/:batchId",                getBatchStatus);
executionRouter.get("/:batchId/export",         exportBatch);
