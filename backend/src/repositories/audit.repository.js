import pg from "pg";
import { config } from "../config/env.js";

const pool = new pg.Pool({ connectionString: config.databaseUrl });

export async function initialiseAuditStore() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS data_quality_audit (
      id BIGSERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      question TEXT NOT NULL,
      assistant_response TEXT NOT NULL,
      tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function writeAudit({ sessionId, question, answer, toolCalls }) {
  await pool.query(
    `INSERT INTO data_quality_audit (session_id, question, assistant_response, tool_calls)
     VALUES ($1, $2, $3, $4)`,
    [sessionId, question, answer, JSON.stringify(toolCalls)]
  );
}
