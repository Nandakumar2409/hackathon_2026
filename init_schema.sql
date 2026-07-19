-- =============================================================================
-- AI-Powered Data Validation Platform — Idempotent Schema Initialisation
-- Run this script against the PostgreSQL repository before starting the app.
-- All statements use IF NOT EXISTS / ON CONFLICT DO NOTHING — safe to re-run.
-- =============================================================================

-- ── Audit trail (existing table, kept here for completeness) ─────────────────
CREATE TABLE IF NOT EXISTS data_quality_audit (
  id                 BIGSERIAL    PRIMARY KEY,
  session_id         TEXT         NOT NULL,
  question           TEXT         NOT NULL,
  assistant_response TEXT         NOT NULL,
  tool_calls         JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Configured data sources ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS data_sources (
  id                 BIGSERIAL    PRIMARY KEY,
  source_name        TEXT         NOT NULL,
  database_type      TEXT         NOT NULL,   -- 'snowflake' | 'mssql'
  host               TEXT,
  database_name      TEXT,
  schema_name        TEXT,
  connection_status  TEXT         NOT NULL DEFAULT 'unknown',
  last_scanned       TIMESTAMPTZ,
  created_on         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_on         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT data_sources_source_name_key UNIQUE (source_name)
);

-- ── Discovered tables ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS metadata_tables (
  id                 BIGSERIAL    PRIMARY KEY,
  data_source_id     BIGINT       NOT NULL REFERENCES data_sources(id) ON DELETE CASCADE,
  database_name      TEXT         NOT NULL,
  schema_name        TEXT         NOT NULL,
  table_name         TEXT         NOT NULL,
  table_type         TEXT         NOT NULL DEFAULT 'TABLE',   -- 'TABLE' | 'VIEW'
  business_layer     TEXT,
  priority           INTEGER      NOT NULL DEFAULT 50,
  row_count          BIGINT,
  created_on         TIMESTAMPTZ,
  last_modified      TIMESTAMPTZ,
  last_scanned       TIMESTAMPTZ,
  active_flag        BOOLEAN      NOT NULL DEFAULT TRUE,
  CONSTRAINT metadata_tables_unique UNIQUE (data_source_id, database_name, schema_name, table_name)
);

-- ── Discovered columns ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS metadata_columns (
  id                 BIGSERIAL    PRIMARY KEY,
  table_id           BIGINT       NOT NULL REFERENCES metadata_tables(id) ON DELETE CASCADE,
  column_name        TEXT         NOT NULL,
  data_type          TEXT         NOT NULL,
  length             INTEGER,
  precision          INTEGER,
  scale              INTEGER,
  nullable           BOOLEAN      NOT NULL DEFAULT TRUE,
  primary_key        BOOLEAN      NOT NULL DEFAULT FALSE,
  foreign_key        BOOLEAN      NOT NULL DEFAULT FALSE,
  unique_key         BOOLEAN      NOT NULL DEFAULT FALSE,
  default_value      TEXT,
  ordinal_position   INTEGER      NOT NULL DEFAULT 1,
  CONSTRAINT metadata_columns_unique UNIQUE (table_id, column_name)
);

-- ── Table relationships (discovered from foreign keys) ───────────────────────
CREATE TABLE IF NOT EXISTS table_relationships (
  id                 BIGSERIAL    PRIMARY KEY,
  parent_table_id    BIGINT       NOT NULL REFERENCES metadata_tables(id) ON DELETE CASCADE,
  parent_column      TEXT         NOT NULL,
  child_table_id     BIGINT       NOT NULL REFERENCES metadata_tables(id) ON DELETE CASCADE,
  child_column       TEXT         NOT NULL,
  relationship_type  TEXT         NOT NULL DEFAULT 'foreign_key',
  CONSTRAINT table_relationships_unique UNIQUE (parent_table_id, parent_column, child_table_id, child_column)
);

-- ── Scan history ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS scan_history (
  id                 BIGSERIAL    PRIMARY KEY,
  data_source_id     BIGINT       NOT NULL REFERENCES data_sources(id) ON DELETE CASCADE,
  scan_start         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  scan_end           TIMESTAMPTZ,
  status             TEXT         NOT NULL DEFAULT 'running',  -- 'running' | 'success' | 'failed'
  tables_scanned     INTEGER      NOT NULL DEFAULT 0,
  errors             TEXT,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Performance indexes ──────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_metadata_tables_source  ON metadata_tables(data_source_id);
CREATE INDEX IF NOT EXISTS idx_metadata_tables_active  ON metadata_tables(data_source_id, active_flag);
CREATE INDEX IF NOT EXISTS idx_metadata_tables_name    ON metadata_tables(table_name);
CREATE INDEX IF NOT EXISTS idx_metadata_columns_table  ON metadata_columns(table_id);
CREATE INDEX IF NOT EXISTS idx_rel_parent              ON table_relationships(parent_table_id);
CREATE INDEX IF NOT EXISTS idx_rel_child               ON table_relationships(child_table_id);
CREATE INDEX IF NOT EXISTS idx_scan_history_source     ON scan_history(data_source_id);
CREATE INDEX IF NOT EXISTS idx_scan_history_status     ON scan_history(status);

-- ── SQL Template Repository ──────────────────────────────────────────────────
-- Stores reusable parameterized SQL templates generated by the LLM.
-- Physical object names are replaced with {{PLACEHOLDER}} tokens.
-- Templates are looked up before every LLM invocation to avoid redundant calls.

CREATE TABLE IF NOT EXISTS validation_sql_templates (
  id                   BIGSERIAL    PRIMARY KEY,
  validation_type      TEXT         NOT NULL,    -- e.g. 'Duplicate Check', 'Null Check'
  database_type        TEXT         NOT NULL,    -- 'snowflake' | 'mssql' | 'postgres'
  transformation_logic TEXT,                     -- canonical description of the logic
  sql_template         TEXT         NOT NULL,    -- original SQL as generated by the LLM
  parameterized_sql    TEXT         NOT NULL,    -- SQL with {{PLACEHOLDER}} tokens
  created_on           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_used            TIMESTAMPTZ,
  usage_count          INTEGER      NOT NULL DEFAULT 0,
  active_flag          BOOLEAN      NOT NULL DEFAULT TRUE
);

-- Unique index handles NULL transformation_logic via COALESCE
CREATE UNIQUE INDEX IF NOT EXISTS idx_vst_unique
  ON validation_sql_templates (validation_type, database_type, COALESCE(transformation_logic, ''));

CREATE INDEX IF NOT EXISTS idx_vst_type         ON validation_sql_templates(validation_type);
CREATE INDEX IF NOT EXISTS idx_vst_db_type      ON validation_sql_templates(database_type);
CREATE INDEX IF NOT EXISTS idx_vst_logic        ON validation_sql_templates(transformation_logic);
CREATE INDEX IF NOT EXISTS idx_vst_active       ON validation_sql_templates(active_flag);
CREATE INDEX IF NOT EXISTS idx_vst_usage        ON validation_sql_templates(usage_count DESC);

-- ── GitHub Repository Discovery ──────────────────────────────────────────────
-- Stores configured GitHub repositories, discovered files, and transformation
-- metadata extracted by the parser layer.  PATs are stored only here and are
-- NEVER forwarded to the LLM.

CREATE TABLE IF NOT EXISTS repositories (
  id                BIGSERIAL    PRIMARY KEY,
  repo_name         TEXT         NOT NULL,
  repo_url          TEXT         NOT NULL,
  branch            TEXT         NOT NULL DEFAULT 'main',
  pat               TEXT,                   -- personal access token (masked in API responses)
  owner             TEXT,                   -- derived from URL
  repo              TEXT,                   -- derived from URL
  connection_status TEXT         NOT NULL DEFAULT 'unknown',
  scan_status       TEXT         NOT NULL DEFAULT 'idle',   -- 'idle'|'scanning'|'refreshing'|'failed'
  last_scanned      TIMESTAMPTZ,
  last_refreshed    TIMESTAMPTZ,
  total_files       INTEGER      NOT NULL DEFAULT 0,
  mapping_files     INTEGER      NOT NULL DEFAULT 0,
  sql_files         INTEGER      NOT NULL DEFAULT 0,
  python_files      INTEGER      NOT NULL DEFAULT 0,
  dbt_models        INTEGER      NOT NULL DEFAULT 0,
  spark_jobs        INTEGER      NOT NULL DEFAULT 0,
  stored_procs      INTEGER      NOT NULL DEFAULT 0,
  ssis_packages     INTEGER      NOT NULL DEFAULT 0,
  adf_pipelines     INTEGER      NOT NULL DEFAULT 0,
  scan_progress     JSONB        NOT NULL DEFAULT '{}',
  created_on        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_on        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT repositories_url_branch_key UNIQUE (repo_url, branch)
);

CREATE TABLE IF NOT EXISTS repository_files (
  id                BIGSERIAL    PRIMARY KEY,
  repository_id     BIGINT       NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  file_path         TEXT         NOT NULL,
  file_name         TEXT         NOT NULL,
  file_type         TEXT         NOT NULL,   -- 'sql'|'python'|'dbt'|'csv'|'json'|'xml'|'excel'|'spark'|'ssis'|'adf'|'stored_procedure'|'other'
  file_hash         TEXT,                    -- SHA-256 hex for change detection
  file_size         BIGINT,
  last_commit_sha   TEXT,
  last_commit_date  TIMESTAMPTZ,
  last_commit_msg   TEXT,
  parsed            BOOLEAN      NOT NULL DEFAULT FALSE,
  parse_method      TEXT,                    -- 'sql_parser'|'python_parser'|'dbt_parser'|'llm'|'skipped'|'no_mappings'
  parse_error       TEXT,
  active_flag       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_on        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_on        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT repository_files_unique UNIQUE (repository_id, file_path)
);

CREATE TABLE IF NOT EXISTS transformation_mappings (
  id                    BIGSERIAL    PRIMARY KEY,
  repository_id         BIGINT       NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  file_id               BIGINT       NOT NULL REFERENCES repository_files(id) ON DELETE CASCADE,
  source_database       TEXT,
  source_schema         TEXT,
  source_table          TEXT         NOT NULL,
  target_database       TEXT,
  target_schema         TEXT,
  target_table          TEXT         NOT NULL,
  transformation_type   TEXT,                 -- 'insert'|'update'|'merge'|'full_load'|'incremental'|'scd'|'create_as_select'|'dbt_model'|'python'|'spark'
  join_conditions       TEXT,
  lookup_tables         JSONB        NOT NULL DEFAULT '[]',
  filters               TEXT,
  business_rules        TEXT,
  active_flag           BOOLEAN      NOT NULL DEFAULT TRUE,
  created_on            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_on            TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS column_transformations (
  id                        BIGSERIAL    PRIMARY KEY,
  mapping_id                BIGINT       NOT NULL REFERENCES transformation_mappings(id) ON DELETE CASCADE,
  source_column             TEXT,
  target_column             TEXT         NOT NULL,
  transformation_expression TEXT,
  transformation_type       TEXT,                -- 'direct'|'derived'|'calculated'|'window'|'aggregation'|'constant'|'lookup'
  is_derived                BOOLEAN      NOT NULL DEFAULT FALSE,
  is_calculated             BOOLEAN      NOT NULL DEFAULT FALSE,
  business_rule             TEXT,
  active_flag               BOOLEAN      NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS transformation_sql_templates (
  id                   BIGSERIAL    PRIMARY KEY,
  repository_id        BIGINT       REFERENCES repositories(id) ON DELETE SET NULL,
  mapping_id           BIGINT       REFERENCES transformation_mappings(id) ON DELETE SET NULL,
  validation_type      TEXT         NOT NULL,
  database_type        TEXT         NOT NULL,
  transformation_logic TEXT,
  sql_template         TEXT         NOT NULL,
  parameterized_sql    TEXT         NOT NULL,
  created_on           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_used            TIMESTAMPTZ,
  usage_count          INTEGER      NOT NULL DEFAULT 0,
  active_flag          BOOLEAN      NOT NULL DEFAULT TRUE
);

-- Unique index with COALESCE to handle NULL transformation_logic (mirrors validation_sql_templates pattern)
CREATE UNIQUE INDEX IF NOT EXISTS idx_tst_unique
  ON transformation_sql_templates (validation_type, database_type, COALESCE(transformation_logic, ''));

-- ── GitHub Discovery Performance Indexes ─────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_repo_files_repo       ON repository_files(repository_id);
CREATE INDEX IF NOT EXISTS idx_repo_files_hash       ON repository_files(file_hash);
CREATE INDEX IF NOT EXISTS idx_repo_files_type       ON repository_files(file_type);
CREATE INDEX IF NOT EXISTS idx_repo_files_active     ON repository_files(repository_id, active_flag);
CREATE INDEX IF NOT EXISTS idx_repo_files_parsed     ON repository_files(repository_id, parsed);
CREATE INDEX IF NOT EXISTS idx_transform_map_src     ON transformation_mappings(source_table);
CREATE INDEX IF NOT EXISTS idx_transform_map_tgt     ON transformation_mappings(target_table);
CREATE INDEX IF NOT EXISTS idx_transform_map_repo    ON transformation_mappings(repository_id);
CREATE INDEX IF NOT EXISTS idx_transform_map_file    ON transformation_mappings(file_id);
CREATE INDEX IF NOT EXISTS idx_transform_map_type    ON transformation_mappings(transformation_type);
CREATE INDEX IF NOT EXISTS idx_col_xform_mapping     ON column_transformations(mapping_id);
CREATE INDEX IF NOT EXISTS idx_col_xform_src_col     ON column_transformations(source_column);
CREATE INDEX IF NOT EXISTS idx_col_xform_tgt_col     ON column_transformations(target_column);
CREATE INDEX IF NOT EXISTS idx_col_xform_type        ON column_transformations(transformation_type);
CREATE INDEX IF NOT EXISTS idx_tst_type              ON transformation_sql_templates(validation_type);
CREATE INDEX IF NOT EXISTS idx_tst_db_type           ON transformation_sql_templates(database_type);
CREATE INDEX IF NOT EXISTS idx_tst_usage             ON transformation_sql_templates(usage_count DESC);
CREATE INDEX IF NOT EXISTS idx_tst_repo              ON transformation_sql_templates(repository_id);

-- ── Execution Batch Tables ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS execution_batches (
  id                BIGSERIAL    PRIMARY KEY,
  session_id        TEXT         NOT NULL,
  original_prompt   TEXT,
  uploaded_files    JSONB        NOT NULL DEFAULT '[]',
  total_rules       INTEGER      NOT NULL DEFAULT 0,
  unique_rules      INTEGER      NOT NULL DEFAULT 0,
  duplicate_rules   INTEGER      NOT NULL DEFAULT 0,
  successful_rules  INTEGER      NOT NULL DEFAULT 0,
  failed_rules      INTEGER      NOT NULL DEFAULT 0,
  skipped_rules     INTEGER      NOT NULL DEFAULT 0,
  total_duration_ms BIGINT,
  status            TEXT         NOT NULL DEFAULT 'pending',
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  completed_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS execution_rules (
  id                  BIGSERIAL    PRIMARY KEY,
  batch_id            BIGINT       NOT NULL REFERENCES execution_batches(id) ON DELETE CASCADE,
  rule_description    TEXT         NOT NULL,
  validation_type     TEXT,
  database_name       TEXT,
  schema_name         TEXT,
  table_name          TEXT,
  status              TEXT         NOT NULL DEFAULT 'pending',
  records_validated   BIGINT,
  failed_records      BIGINT,
  sql_template_used   BOOLEAN      NOT NULL DEFAULT FALSE,
  execution_time_ms   BIGINT,
  error_message       TEXT,
  result_data         JSONB        NOT NULL DEFAULT '{}',
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Skill Definitions ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS skill_definitions (
  id                  BIGSERIAL    PRIMARY KEY,
  skill_name          TEXT         NOT NULL UNIQUE,
  category            TEXT         NOT NULL,
  description         TEXT         NOT NULL,
  workflow            TEXT,
  supported_databases TEXT[]       NOT NULL DEFAULT '{}',
  example_usage       TEXT,
  version             TEXT         NOT NULL DEFAULT '1.0',
  active_flag         BOOLEAN      NOT NULL DEFAULT TRUE,
  created_on          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Execution + Skill Indexes ─────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_eb_session    ON execution_batches(session_id);
CREATE INDEX IF NOT EXISTS idx_eb_status     ON execution_batches(status);
CREATE INDEX IF NOT EXISTS idx_eb_created    ON execution_batches(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_er_batch      ON execution_rules(batch_id);
CREATE INDEX IF NOT EXISTS idx_er_status     ON execution_rules(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_sd_category   ON skill_definitions(category);
CREATE INDEX IF NOT EXISTS idx_sd_active     ON skill_definitions(active_flag);

-- ── Skill Seed Data ───────────────────────────────────────────────────────────
INSERT INTO skill_definitions (skill_name, category, description, workflow, supported_databases, example_usage, version) VALUES
('Source-to-Target Reconciliation', 'Reconciliation',
 'Compare source and target datasets row-by-row to validate completeness and accuracy of ETL loads.',
 '1. Receive source dataset and target dataset' || E'\n' || '2. Perform full outer join on key columns' || E'\n' || '3. Detect source orphans, target orphans, and mismatches' || E'\n' || '4. Calculate match rate and generate difference report',
 ARRAY['snowflake','mssql','postgresql'], 'Validate FACT_SALES loaded correctly from SOURCE_SALES', '1.0'),

('Record Count Validation', 'Completeness',
 'Assert that source and target record counts match within an acceptable tolerance.',
 '1. Execute COUNT(*) on source' || E'\n' || '2. Execute COUNT(*) on target' || E'\n' || '3. Compare counts and calculate variance' || E'\n' || '4. Pass if within tolerance, fail otherwise',
 ARRAY['snowflake','mssql','postgresql'], 'Verify 1,000,000 rows loaded into DIM_CUSTOMER', '1.0'),

('Duplicate Validation', 'Uniqueness',
 'Detect duplicate keys or rows in source or target datasets.',
 '1. Group by key columns' || E'\n' || '2. Count occurrences per group' || E'\n' || '3. Flag groups with count > 1' || E'\n' || '4. Report duplicate rate and sample rows',
 ARRAY['snowflake','mssql','postgresql'], 'Check for duplicate CUSTOMER_ID in DIM_CUSTOMER', '1.0'),

('Null Validation', 'Completeness',
 'Assert nullability rules on required columns to ensure no unexpected null values.',
 '1. For each required column: COUNT(CASE WHEN col IS NULL THEN 1 END)' || E'\n' || '2. Compare null count against threshold' || E'\n' || '3. Report columns and rows with unexpected nulls',
 ARRAY['snowflake','mssql','postgresql'], 'Verify ORDER_DATE is not null in FACT_ORDERS', '1.0'),

('Primary Key Validation', 'Integrity',
 'Verify uniqueness and non-null constraints on primary key columns.',
 '1. Check for NULL values in PK columns' || E'\n' || '2. Check for duplicate PK values' || E'\n' || '3. Report violations with row counts',
 ARRAY['snowflake','mssql','postgresql'], 'Validate PRODUCT_ID is unique and non-null in DIM_PRODUCT', '1.0'),

('Foreign Key Validation', 'Integrity',
 'Verify that foreign key values in child tables exist in parent tables.',
 '1. LEFT JOIN child to parent on FK column' || E'\n' || '2. Identify child rows with no parent match' || E'\n' || '3. Report orphan count and sample rows',
 ARRAY['snowflake','mssql','postgresql'], 'Validate CUSTOMER_ID in FACT_SALES references DIM_CUSTOMER', '1.0'),

('Referential Integrity Validation', 'Integrity',
 'Cross-system referential integrity checks across multiple datasets or databases.',
 '1. Identify all FK relationships across systems' || E'\n' || '2. For each relationship: check orphan rows' || E'\n' || '3. Aggregate violations into integrity report',
 ARRAY['snowflake','mssql','postgresql'], 'Validate cross-database references between DWH and staging', '1.0'),

('Data Type Validation', 'Conformity',
 'Assert that column data conforms to declared data types and format patterns.',
 '1. For each column: attempt type cast or pattern match' || E'\n' || '2. Count rows that fail type validation' || E'\n' || '3. Report non-conforming values with sample data',
 ARRAY['snowflake','mssql','postgresql'], 'Verify TRANSACTION_DATE follows YYYY-MM-DD format', '1.0'),

('CDC Validation', 'Completeness',
 'Verify that change data capture records are complete, correctly sequenced, and no changes are lost.',
 '1. Compare CDC log record count vs source change count' || E'\n' || '2. Verify LSN/timestamp sequence continuity' || E'\n' || '3. Spot-check sample changes end-to-end' || E'\n' || '4. Report missing or out-of-order events',
 ARRAY['snowflake','mssql'], 'Validate CDC pipeline captured all updates to ORDERS table', '1.0'),

('Incremental Load Validation', 'Completeness',
 'Confirm incremental loads contain only new and changed records without duplicates or missing data.',
 '1. Identify watermark (last load timestamp or LSN)' || E'\n' || '2. Query source for records after watermark' || E'\n' || '3. Compare with incremental batch contents' || E'\n' || '4. Report missing, extra, or duplicate records',
 ARRAY['snowflake','mssql','postgresql'], 'Validate daily incremental load of FACT_TRANSACTIONS', '1.0'),

('Lookup Validation', 'Conformity',
 'Validate that lookup/reference table joins return expected values for all FK references.',
 '1. Join fact/child table to lookup/dimension table' || E'\n' || '2. Identify unresolved (NULL) lookups' || E'\n' || '3. Report lookup failure rate and sample keys',
 ARRAY['snowflake','mssql','postgresql'], 'Validate PRODUCT_CODE resolves in PRODUCT_LOOKUP table', '1.0'),

('Aggregation Validation', 'Accuracy',
 'Assert that SUM, COUNT, and AVG aggregations match expected or pre-computed results.',
 '1. Execute aggregation SQL on source' || E'\n' || '2. Execute same aggregation on target' || E'\n' || '3. Compare results within tolerance' || E'\n' || '4. Report variance amounts and percentages',
 ARRAY['snowflake','mssql','postgresql'], 'Verify total revenue in FACT_SALES matches source system', '1.0'),

('DDL Validation', 'Structure',
 'Compare actual DDL against expected DDL from the transformation repository.',
 '1. Retrieve expected DDL from Transformation Repository' || E'\n' || '2. Retrieve actual DDL from Metadata Repository' || E'\n' || '3. Diff column names, types, constraints' || E'\n' || '4. Report structural deviations',
 ARRAY['snowflake','mssql','postgresql'], 'Validate FACT_SALES table DDL matches design document', '1.0'),

('Schema Validation', 'Structure',
 'Full schema comparison including data types, lengths, precision, scale, nullability, and constraints.',
 '1. Retrieve expected schema from Transformation Repository' || E'\n' || '2. Retrieve actual schema from Metadata Repository' || E'\n' || '3. Compare all attributes: name, type, length, precision, scale, nullable, PK, FK, unique, default' || E'\n' || '4. Generate detailed comparison report with pass/fail per column',
 ARRAY['snowflake','mssql','postgresql'], 'Validate DIM_CUSTOMER schema matches target design', '1.0'),

('Table Structure Validation', 'Structure',
 'Validate column presence, order, and data type compatibility between source and target.',
 '1. List source columns with ordinal positions' || E'\n' || '2. List target columns with ordinal positions' || E'\n' || '3. Check for missing, extra, or reordered columns' || E'\n' || '4. Check data type compatibility for each matched column',
 ARRAY['snowflake','mssql','postgresql'], 'Validate staging and production table structures match', '1.0'),

('Transformation Validation', 'Accuracy',
 'Verify that column-level transformation logic produces the correct output values.',
 '1. Retrieve transformation logic from Transformation Repository' || E'\n' || '2. Apply transformation to source data sample' || E'\n' || '3. Compare computed values with target values' || E'\n' || '4. Report transformation error rate and sample deviations',
 ARRAY['snowflake','mssql','postgresql'], 'Validate FULL_NAME = FIRST_NAME || LAST_NAME in DIM_CUSTOMER', '1.0')

ON CONFLICT (skill_name) DO NOTHING;

-- ── Conversation History ──────────────────────────────────────────────────────
-- Persisted conversation threads (replaces the in-memory Map in chat.controller).
-- session_id is the anonymous browser UUID stored in localStorage.

CREATE TABLE IF NOT EXISTS conversations (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  TEXT         NOT NULL,
  title       TEXT         NOT NULL DEFAULT 'New Conversation',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_conversations_session ON conversations(session_id);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);

-- ── Conversation Messages ─────────────────────────────────────────────────────
-- Every user and assistant turn, with full execution metadata on assistant rows.

CREATE TABLE IF NOT EXISTS conversation_messages (
  id                        BIGSERIAL    PRIMARY KEY,
  conversation_id           UUID         NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role                      TEXT         NOT NULL CHECK (role IN ('user', 'assistant')),
  content                   TEXT         NOT NULL,
  -- Execution metadata (assistant messages only)
  from_cache                BOOLEAN,
  cache_hit                 BOOLEAN,
  validation_type           TEXT,
  sql_used                  TEXT,
  template_id               BIGINT       REFERENCES validation_sql_templates(id),
  execution_time_ms         INTEGER,
  prompt_stored             BOOLEAN,
  metadata_lookup_performed BOOLEAN,
  similar_prompt_found      BOOLEAN,
  new_template_created      BOOLEAN,
  tool_calls                JSONB,
  token_usage               JSONB,
  created_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_conv_messages_conv ON conversation_messages(conversation_id);

-- ── Prompt Repository ─────────────────────────────────────────────────────────
-- Every user prompt with full metadata for auditability and cache analysis.

CREATE TABLE IF NOT EXISTS prompt_repository (
  id                BIGSERIAL    PRIMARY KEY,
  conversation_id   UUID         REFERENCES conversations(id),
  session_id        TEXT         NOT NULL,
  original_prompt   TEXT         NOT NULL,
  normalized_prompt TEXT,
  intent            TEXT,
  validation_type   TEXT,
  db_type           TEXT,
  generated_sql     TEXT,
  reused_sql        BOOLEAN      NOT NULL DEFAULT FALSE,
  cache_hit         BOOLEAN      NOT NULL DEFAULT FALSE,
  template_id       BIGINT       REFERENCES validation_sql_templates(id),
  execution_result  JSONB,
  embedding         float4[],
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_prompt_repo_session  ON prompt_repository(session_id);
CREATE INDEX IF NOT EXISTS idx_prompt_repo_conv     ON prompt_repository(conversation_id);
CREATE INDEX IF NOT EXISTS idx_prompt_repo_type     ON prompt_repository(validation_type);
CREATE INDEX IF NOT EXISTS idx_prompt_repo_created  ON prompt_repository(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prompt_repo_db_type  ON prompt_repository(db_type);
CREATE INDEX IF NOT EXISTS idx_prompt_repo_sql_present ON prompt_repository(db_type) WHERE generated_sql IS NOT NULL;
