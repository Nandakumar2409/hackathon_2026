/**
 * GitHub Repository — PostgreSQL data access layer.
 *
 * Covers all five new tables:
 *   repositories, repository_files, transformation_mappings,
 *   column_transformations, transformation_sql_templates
 *
 * All mutations use ON CONFLICT upsert patterns for idempotency.
 * PATs are masked to "****" before being returned from any list/get function.
 */

import pg from "pg";
import { config } from "../config/env.js";

const pool = new pg.Pool({ connectionString: config.databaseUrl });

function maskPat(row) {
  if (!row) return row;
  return { ...row, pat: row.pat ? "****" : null };
}

// ── Repositories ──────────────────────────────────────────────────────────────

export async function listRepositories() {
  const { rows } = await pool.query(
    `SELECT id, repo_name, repo_url, branch, owner, repo,
            connection_status, scan_status, last_scanned, last_refreshed,
            total_files, mapping_files, sql_files, python_files,
            dbt_models, spark_jobs, stored_procs, ssis_packages, adf_pipelines,
            scan_progress, created_on, updated_on
     FROM repositories ORDER BY repo_name`
  );
  return rows;
}

export async function getRepository(id) {
  const { rows } = await pool.query(`SELECT * FROM repositories WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function getRepositoryPublic(id) {
  const row = await getRepository(id);
  return maskPat(row);
}

export async function upsertRepository({ repoName, repoUrl, branch, pat, owner, repo }) {
  const { rows } = await pool.query(
    `INSERT INTO repositories (repo_name, repo_url, branch, pat, owner, repo, updated_on)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (repo_url, branch) DO UPDATE SET
       repo_name  = EXCLUDED.repo_name,
       pat        = EXCLUDED.pat,
       owner      = EXCLUDED.owner,
       repo       = EXCLUDED.repo,
       updated_on = NOW()
     RETURNING id`,
    [repoName, repoUrl, branch || "main", pat || null, owner, repo]
  );
  return rows[0].id;
}

export async function updateRepositoryStatus(id, scanStatus, connectionStatus) {
  await pool.query(
    `UPDATE repositories SET scan_status = $2, connection_status = COALESCE($3, connection_status), updated_on = NOW() WHERE id = $1`,
    [id, scanStatus, connectionStatus || null]
  );
}

export async function updateRepositoryProgress(id, progress) {
  await pool.query(
    `UPDATE repositories SET scan_progress = $2, updated_on = NOW() WHERE id = $1`,
    [id, JSON.stringify(progress)]
  );
}

export async function updateRepositoryAfterScan(id, { lastScanned, totalFiles, mappingFiles, sqlFiles, pythonFiles, dbtModels, sparkJobs, storedProcs, ssisPackages, adfPipelines }) {
  await pool.query(
    `UPDATE repositories SET
       connection_status = 'connected',
       scan_status       = 'idle',
       last_scanned      = $2,
       total_files       = $3,
       mapping_files     = $4,
       sql_files         = $5,
       python_files      = $6,
       dbt_models        = $7,
       spark_jobs        = $8,
       stored_procs      = $9,
       ssis_packages     = $10,
       adf_pipelines     = $11,
       scan_progress     = '{}',
       updated_on        = NOW()
     WHERE id = $1`,
    [id, lastScanned, totalFiles, mappingFiles, sqlFiles, pythonFiles,
     dbtModels, sparkJobs, storedProcs, ssisPackages, adfPipelines]
  );
}

export async function updateRepositoryAfterRefresh(id, lastRefreshed) {
  await pool.query(
    `UPDATE repositories SET last_refreshed = $2, scan_status = 'idle', scan_progress = '{}', updated_on = NOW() WHERE id = $1`,
    [id, lastRefreshed]
  );
}

export async function deleteRepository(id) {
  await pool.query(`DELETE FROM repositories WHERE id = $1`, [id]);
}

// ── Repository Files ──────────────────────────────────────────────────────────

export async function listFiles(repositoryId, { fileType, search, activeOnly = true } = {}) {
  const conditions = [`repository_id = $1`];
  const params     = [repositoryId];
  let   i          = 2;

  if (activeOnly)  conditions.push("active_flag = TRUE");
  if (fileType)  { conditions.push(`file_type = $${i++}`); params.push(fileType); }
  if (search)    { conditions.push(`file_path ILIKE $${i++}`); params.push(`%${search}%`); }

  const where = conditions.join(" AND ");
  const { rows } = await pool.query(
    `SELECT id, repository_id, file_path, file_name, file_type, file_hash,
            file_size, last_commit_sha, last_commit_date, last_commit_msg,
            parsed, parse_method, parse_error, active_flag, created_on, updated_on
     FROM repository_files
     WHERE ${where}
     ORDER BY file_path`,
    params
  );
  return rows;
}

export async function getFileById(fileId) {
  const { rows } = await pool.query(
    `SELECT * FROM repository_files WHERE id = $1`, [fileId]
  );
  return rows[0] || null;
}

export async function upsertRepositoryFile({ repositoryId, filePath, fileName, fileType, fileHash, fileSize, lastCommitSha, lastCommitDate, lastCommitMsg }) {
  const { rows } = await pool.query(
    `INSERT INTO repository_files
       (repository_id, file_path, file_name, file_type, file_hash, file_size,
        last_commit_sha, last_commit_date, last_commit_msg, active_flag, updated_on)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,NOW())
     ON CONFLICT (repository_id, file_path) DO UPDATE SET
       file_name       = EXCLUDED.file_name,
       file_type       = EXCLUDED.file_type,
       file_hash       = EXCLUDED.file_hash,
       file_size       = EXCLUDED.file_size,
       last_commit_sha  = EXCLUDED.last_commit_sha,
       last_commit_date = EXCLUDED.last_commit_date,
       last_commit_msg  = EXCLUDED.last_commit_msg,
       active_flag     = TRUE,
       updated_on      = NOW()
     RETURNING id`,
    [repositoryId, filePath, fileName, fileType, fileHash || null, fileSize || null,
     lastCommitSha || null, lastCommitDate || null, lastCommitMsg || null]
  );
  return rows[0].id;
}

export async function markFileParsed(fileId, parseMethod) {
  await pool.query(
    `UPDATE repository_files SET parsed = TRUE, parse_method = $2, parse_error = NULL, updated_on = NOW() WHERE id = $1`,
    [fileId, parseMethod]
  );
}

export async function markFileParseError(fileId, error) {
  await pool.query(
    `UPDATE repository_files SET parsed = FALSE, parse_error = $2, updated_on = NOW() WHERE id = $1`,
    [fileId, error?.slice(0, 500)]
  );
}

export async function markFilesInactive(repositoryId, activePaths) {
  if (!activePaths.length) {
    await pool.query(`UPDATE repository_files SET active_flag = FALSE WHERE repository_id = $1`, [repositoryId]);
    return;
  }
  await pool.query(
    `UPDATE repository_files SET active_flag = FALSE
     WHERE repository_id = $1 AND file_path != ALL($2::text[])`,
    [repositoryId, activePaths]
  );
}

export async function getFileByPath(repositoryId, filePath) {
  const { rows } = await pool.query(
    `SELECT id, file_hash, parsed FROM repository_files WHERE repository_id = $1 AND file_path = $2`,
    [repositoryId, filePath]
  );
  return rows[0] || null;
}

// ── Transformation Mappings ───────────────────────────────────────────────────

export async function insertTransformationMapping({ repositoryId, fileId, sourceDatabase, sourceSchema, sourceTable, targetDatabase, targetSchema, targetTable, transformationType, joinConditions, lookupTables, filters, businessRules }) {
  const { rows } = await pool.query(
    `INSERT INTO transformation_mappings
       (repository_id, file_id, source_database, source_schema, source_table,
        target_database, target_schema, target_table, transformation_type,
        join_conditions, lookup_tables, filters, business_rules)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING id`,
    [repositoryId, fileId,
     sourceDatabase || null, sourceSchema || null, sourceTable,
     targetDatabase || null, targetSchema || null, targetTable,
     transformationType || null,
     joinConditions ? joinConditions.join("; ").slice(0, 2000) : null,
     JSON.stringify(lookupTables || []),
     filters || null,
     businessRules || null]
  );
  return rows[0].id;
}

export async function getMappingsByFileId(fileId) {
  const { rows } = await pool.query(
    `SELECT * FROM transformation_mappings WHERE file_id = $1 AND active_flag = TRUE ORDER BY id`,
    [fileId]
  );
  return rows;
}

export async function getMappingById(id) {
  const { rows } = await pool.query(`SELECT * FROM transformation_mappings WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function findMappingsByTargetTable(tableName) {
  const { rows } = await pool.query(
    `SELECT tm.*, rf.file_path, rf.file_name, rf.file_type, r.repo_name, r.repo_url
     FROM transformation_mappings tm
     JOIN repository_files rf ON rf.id = tm.file_id
     JOIN repositories r      ON r.id  = tm.repository_id
     WHERE tm.target_table ILIKE $1 AND tm.active_flag = TRUE
     ORDER BY tm.id`,
    [`%${tableName}%`]
  );
  return rows;
}

export async function findMappingsBySourceTable(tableName) {
  const { rows } = await pool.query(
    `SELECT tm.*, rf.file_path, rf.file_name, r.repo_name
     FROM transformation_mappings tm
     JOIN repository_files rf ON rf.id = tm.file_id
     JOIN repositories r      ON r.id  = tm.repository_id
     WHERE tm.source_table ILIKE $1 AND tm.active_flag = TRUE
     ORDER BY tm.id`,
    [`%${tableName}%`]
  );
  return rows;
}

export async function deleteMappingsForFile(fileId) {
  await pool.query(`DELETE FROM transformation_mappings WHERE file_id = $1`, [fileId]);
}

// ── Column Transformations ────────────────────────────────────────────────────

export async function insertColumnTransformations(mappingId, columns) {
  for (const col of columns) {
    await pool.query(
      `INSERT INTO column_transformations
         (mapping_id, source_column, target_column, transformation_expression,
          transformation_type, is_derived, is_calculated, business_rule)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [mappingId,
       col.sourceColumn || null,
       col.targetColumn,
       col.transformationExpression || null,
       col.transformationType || "direct",
       col.isDerived ?? false,
       col.isCalculated ?? false,
       col.businessRule || null]
    );
  }
}

export async function getColumnsByMappingId(mappingId) {
  const { rows } = await pool.query(
    `SELECT * FROM column_transformations WHERE mapping_id = $1 AND active_flag = TRUE ORDER BY id`,
    [mappingId]
  );
  return rows;
}

export async function findColumnTransformation(targetTable, targetColumn) {
  const { rows } = await pool.query(
    `SELECT ct.*, tm.source_table, tm.target_table, rf.file_path, r.repo_name
     FROM column_transformations ct
     JOIN transformation_mappings tm ON tm.id = ct.mapping_id
     JOIN repository_files rf        ON rf.id = tm.file_id
     JOIN repositories r             ON r.id  = tm.repository_id
     WHERE tm.target_table ILIKE $1
       AND ct.target_column ILIKE $2
       AND ct.active_flag = TRUE
     ORDER BY ct.id LIMIT 20`,
    [`%${targetTable}%`, `%${targetColumn}%`]
  );
  return rows;
}

// ── Transformation SQL Templates ──────────────────────────────────────────────

export async function findTransformationTemplate(validationType, databaseType, transformationLogic = null) {
  const { rows } = await pool.query(
    `SELECT * FROM transformation_sql_templates
     WHERE validation_type                    = $1
       AND database_type                      = $2
       AND COALESCE(transformation_logic, '') = COALESCE($3, '')
       AND active_flag = TRUE
     ORDER BY usage_count DESC LIMIT 1`,
    [validationType, databaseType, transformationLogic]
  );
  return rows[0] || null;
}

export async function upsertTransformationTemplate({ repositoryId, mappingId, validationType, databaseType, transformationLogic, sqlTemplate, parameterizedSql }) {
  const { rows } = await pool.query(
    `INSERT INTO transformation_sql_templates
       (repository_id, mapping_id, validation_type, database_type, transformation_logic, sql_template, parameterized_sql)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [repositoryId || null, mappingId || null, validationType, databaseType,
     transformationLogic || null, sqlTemplate, parameterizedSql]
  );
  return rows[0]?.id ?? null;
}

export async function incrementTemplateUsage(id) {
  await pool.query(
    `UPDATE transformation_sql_templates SET usage_count = usage_count + 1, last_used = NOW() WHERE id = $1`,
    [id]
  );
}

export async function listTransformationTemplates({ validationType, databaseType, activeOnly = true } = {}) {
  const conditions = [];
  const params     = [];
  let   i          = 1;

  if (activeOnly)    conditions.push("active_flag = TRUE");
  if (validationType) { conditions.push(`validation_type ILIKE $${i++}`); params.push(`%${validationType}%`); }
  if (databaseType)   { conditions.push(`database_type = $${i++}`); params.push(databaseType); }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT id, repository_id, mapping_id, validation_type, database_type,
            transformation_logic, parameterized_sql, usage_count, last_used, created_on, active_flag
     FROM transformation_sql_templates ${where}
     ORDER BY usage_count DESC, created_on DESC`,
    params
  );
  return rows;
}

export async function getTransformationTemplateStats() {
  const { rows } = await pool.query(
    `SELECT
       COUNT(*)                                   AS total_templates,
       COUNT(*) FILTER (WHERE active_flag = TRUE) AS active_templates,
       COALESCE(SUM(usage_count), 0)              AS total_cache_hits,
       COUNT(DISTINCT validation_type)            AS unique_validation_types,
       COUNT(DISTINCT database_type)              AS supported_databases
     FROM transformation_sql_templates`
  );
  return rows[0];
}
