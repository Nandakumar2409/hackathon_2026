import pg from "pg";
import { config } from "../config/env.js";

const pool = new pg.Pool({ connectionString: config.databaseUrl });

// ── Lookups ──────────────────────────────────────────────────────────────────

/**
 * Rule 1 & 2: exact match on validation type + database type.
 * If transformation_logic is supplied, it must also match.
 */
export async function findTemplate(validationType, databaseType, transformationLogic = null) {
  const { rows } = await pool.query(
    `SELECT * FROM validation_sql_templates
     WHERE validation_type                        = $1
       AND database_type                          = $2
       AND COALESCE(transformation_logic, '')     = COALESCE($3, '')
       AND active_flag = TRUE
     ORDER BY usage_count DESC
     LIMIT 1`,
    [validationType, databaseType, transformationLogic]
  );
  return rows[0] || null;
}

/**
 * Rule 3 fallback: same validation type, any database type.
 * Used to find a source template for dialect conversion.
 */
export async function findTemplateAnyDb(validationType, transformationLogic = null) {
  const { rows } = await pool.query(
    `SELECT * FROM validation_sql_templates
     WHERE validation_type                    = $1
       AND COALESCE(transformation_logic, '') = COALESCE($2, '')
       AND active_flag = TRUE
     ORDER BY usage_count DESC
     LIMIT 1`,
    [validationType, transformationLogic]
  );
  return rows[0] || null;
}

/** Rule 4: look up by transformation logic + database type. */
export async function findByTransformationLogic(transformationLogic, databaseType) {
  if (!transformationLogic) return null;
  const { rows } = await pool.query(
    `SELECT * FROM validation_sql_templates
     WHERE transformation_logic = $1
       AND database_type        = $2
       AND active_flag          = TRUE
     ORDER BY usage_count DESC
     LIMIT 1`,
    [transformationLogic, databaseType]
  );
  return rows[0] || null;
}

// ── Mutations ────────────────────────────────────────────────────────────────

/**
 * Insert a new template. Skips silently if the unique index fires
 * (same validation_type + database_type + transformation_logic already exists).
 * Returns the new id, or null if it was a duplicate.
 */
export async function upsertTemplate({
  validationType,
  databaseType,
  transformationLogic,
  sqlTemplate,
  parameterizedSql,
}) {
  const { rows } = await pool.query(
    `INSERT INTO validation_sql_templates
       (validation_type, database_type, transformation_logic, sql_template, parameterized_sql)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      validationType,
      databaseType,
      transformationLogic || null,
      sqlTemplate,
      parameterizedSql,
    ]
  );
  return rows[0]?.id ?? null;
}

export async function incrementUsage(id) {
  await pool.query(
    `UPDATE validation_sql_templates
     SET usage_count = usage_count + 1, last_used = NOW()
     WHERE id = $1`,
    [id]
  );
}

export async function setTemplateActive(id, active) {
  await pool.query(
    `UPDATE validation_sql_templates SET active_flag = $2 WHERE id = $1`,
    [id, active]
  );
}

// ── Queries ──────────────────────────────────────────────────────────────────

export async function listTemplates({ validationType, databaseType, activeOnly = true } = {}) {
  const conditions = [];
  const params     = [];
  let   i          = 1;

  if (activeOnly)   conditions.push("active_flag = TRUE");
  if (validationType) {
    conditions.push(`validation_type ILIKE $${i++}`);
    params.push(`%${validationType}%`);
  }
  if (databaseType) {
    conditions.push(`database_type = $${i++}`);
    params.push(databaseType);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT id, validation_type, database_type, transformation_logic, parameterized_sql,
            usage_count, last_used, created_on, active_flag
     FROM validation_sql_templates
     ${where}
     ORDER BY usage_count DESC, created_on DESC`,
    params
  );
  return rows;
}

export async function getTemplateById(id) {
  const { rows } = await pool.query(
    `SELECT * FROM validation_sql_templates WHERE id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function getStats() {
  const { rows } = await pool.query(
    `SELECT
       COUNT(*)                                      AS total_templates,
       COUNT(*) FILTER (WHERE active_flag = TRUE)    AS active_templates,
       COALESCE(SUM(usage_count), 0)                AS total_cache_hits,
       COUNT(DISTINCT validation_type)               AS unique_validation_types,
       COUNT(DISTINCT database_type)                 AS supported_databases
     FROM validation_sql_templates`
  );
  return rows[0];
}
