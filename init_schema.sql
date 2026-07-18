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
