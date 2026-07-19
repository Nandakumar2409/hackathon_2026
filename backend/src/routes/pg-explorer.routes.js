import { Router } from "express";
import { listTables, getTableData } from "../controllers/pg-explorer.controller.js";

export const pgExplorerRouter = Router();

pgExplorerRouter.get("/tables",            listTables);
pgExplorerRouter.get("/tables/:tableName", getTableData);
