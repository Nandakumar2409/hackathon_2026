import { pool } from "./db.js";

export async function createBatch({ sessionId, originalPrompt, uploadedFiles = [] }) {
  const res = await pool.query(
    `INSERT INTO execution_batches (session_id, original_prompt, uploaded_files, status)
     VALUES ($1, $2, $3, 'pending') RETURNING id`,
    [sessionId, originalPrompt || null, JSON.stringify(uploadedFiles)]
  );
  return res.rows[0].id;
}

export async function updateBatch(id, fields) {
  const keys   = Object.keys(fields);
  const values = Object.values(fields);
  const set    = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  await pool.query(`UPDATE execution_batches SET ${set} WHERE id = $1`, [id, ...values]);
}

export async function insertRule(batchId, { ruleDescription, validationType, databaseName, schemaName, tableName }) {
  const res = await pool.query(
    `INSERT INTO execution_rules (batch_id, rule_description, validation_type, database_name, schema_name, table_name)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [batchId, ruleDescription, validationType || null, databaseName || null, schemaName || null, tableName || null]
  );
  return res.rows[0].id;
}

export async function updateRule(id, fields) {
  const keys   = Object.keys(fields);
  const values = Object.values(fields);
  const set    = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  await pool.query(`UPDATE execution_rules SET ${set} WHERE id = $1`, [id, ...values]);
}

export async function getBatch(id) {
  const res = await pool.query(`SELECT * FROM execution_batches WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

export async function getRulesForBatch(batchId) {
  const res = await pool.query(
    `SELECT * FROM execution_rules WHERE batch_id = $1 ORDER BY id`,
    [batchId]
  );
  return res.rows;
}

export async function getBatchDetail(id) {
  const batch = await getBatch(id);
  if (!batch) return null;
  const rules = await getRulesForBatch(id);
  return { ...batch, rules };
}

export async function listBatches(limit = 50) {
  const res = await pool.query(
    `SELECT id, session_id, original_prompt, uploaded_files, total_rules, unique_rules,
            duplicate_rules, successful_rules, failed_rules, skipped_rules,
            total_duration_ms, status, created_at, completed_at
     FROM execution_batches
     ORDER BY created_at DESC
     LIMIT $1`,
    [limit]
  );
  return res.rows;
}
