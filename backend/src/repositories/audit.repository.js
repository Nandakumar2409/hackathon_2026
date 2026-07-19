import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { pool } from "./db.js";

const _schemaPath = join(dirname(fileURLToPath(import.meta.url)), "../../../init_schema.sql");

export async function initialiseAuditStore() {
  const sql = readFileSync(_schemaPath, "utf8");
  await pool.query(sql);
}

export async function writeAudit({ sessionId, question, answer, toolCalls }) {
  await pool.query(
    `INSERT INTO data_quality_audit (session_id, question, assistant_response, tool_calls)
     VALUES ($1, $2, $3, $4)`,
    [sessionId, question, answer, JSON.stringify(toolCalls)]
  );
}
