# hackathon_2026

## AI Data Validation Platform

React + Express platform for metadata-driven data quality validation, ETL transformation discovery, and AI-assisted SQL generation. Connects to Snowflake and SQL Server for live query execution, stores all metadata in PostgreSQL, and uses Claude as the reasoning engine.

## Architecture

```
React UI -> Express API -> Claude tool loop -> Snowflake / SQL Server -> Claude explanation
              <->
          PostgreSQL (metadata, audit, SQL templates, GitHub discovery, execution history)
```

## Navigation

| Page | Description |
|---|---|
| **🏠 Dashboard** | Aggregate KPI cards — connected sources, databases, tables, SQL templates, skills |
| **💬 AI Chat** | Ask data quality questions; attach CSV/Excel/TXT rule files for batch validation |
| **🗂️ Metadata Discovery** | Scan connected databases; explore schemas, tables, columns, and data previews |
| **🗄️ SQL Template Repository** | Browse and manage reusable parameterized SQL validation templates |
| **🧩 Skills Repository** | Catalog of 16 enterprise validation skills with workflow and usage details |
| **📊 Execution History** | Persistent log of all batch validation runs with Excel and PDF export |
| **⚙️ Settings** | Data source connections and GitHub repository configuration |

## Prerequisites

- Node.js 18+
- PostgreSQL 14+
- Snowflake account (optional — SQL Server only is also supported)
- Anthropic API key
- `xlsx` and `pdfkit` npm packages (installed automatically via `npm install`)

## Setup

### 1. Environment

Copy `backend/.env.example` to `backend/.env` and fill in all values:

```env
# Server
PORT=3001

# Anthropic
ANTHROPIC_API_KEY=sk-ant-...

# PostgreSQL
DATABASE_URL=postgresql://user:password@localhost:5432/dbname

# Snowflake (optional)
SNOWFLAKE_ACCOUNT=myorg-myaccount
SNOWFLAKE_USER=svc_dq_user
SNOWFLAKE_PASSWORD=...
SNOWFLAKE_WAREHOUSE=COMPUTE_WH
SNOWFLAKE_DATABASE=MY_DB
SNOWFLAKE_SCHEMA=PUBLIC
SNOWFLAKE_ROLE=DATA_QUALITY_ROLE

# SQL Server (optional)
SQLSERVER_HOST=localhost
SQLSERVER_PORT=1433
SQLSERVER_DATABASE=AdventureWorks
SQLSERVER_USER=sa
SQLSERVER_PASSWORD=...

# GitHub connector
GITHUB_DEFAULT_BRANCH=main
GITHUB_API_BASE_URL=https://api.github.com
GITHUB_MAX_FILE_SIZE_KB=500
```

> The Snowflake account identifier comes from Snowsight -> **Connect a tool to Snowflake**. Do not include `.snowflakecomputing.com`.

### 2. Database

Create an empty PostgreSQL database then run the schema initialisation script:

```powershell
psql $env:DATABASE_URL -f backend/src/init_schema.sql
```

The script is idempotent — safe to re-run after upgrades. It creates all tables, indexes, and seeds the 16 validation skill definitions automatically.

### 3. Install dependencies

```powershell
npm install
```

### 4. Start

```powershell
# Two separate terminals
npm run dev:backend    # Express on http://localhost:3001
npm run dev:frontend   # Vite on http://localhost:5173
```

Open `http://localhost:5173`.

---

## AI Chat — Batch Rule Validation

The AI Chat page supports two modes:

### Conversational mode
Type any data quality question. Claude queries your connected databases and explains the results.

### Batch validation mode
Attach one or more files (CSV, Excel, TXT) containing a list of validation rules. The platform:

1. Parses every rule from all attached files
2. Deduplicates rules (case-insensitive, punctuation-normalized)
3. Resolves the validation type for each rule
4. Checks the SQL Template Repository for reusable cached SQL
5. Falls back to LLM generation only when no template exists
6. Stores newly generated SQL for future reuse
7. Displays the **Execution Results Dashboard** — summary cards + per-rule grid + **Export to Excel** (.xlsx, two sheets: Summary + Rules) and **Export to PDF** buttons

Progress is shown in real time while the batch runs. Results are also stored in **Execution History**.

---

## Metadata Discovery

### Database explorer
Select a data source in the left panel to see an overview of its schemas, tables, views, and validation capabilities. Click **↻ Scan Now** to refresh metadata.

### Table detail tabs
Click any table to open its detail panel with three tabs:

| Tab | Content |
|---|---|
| **Overview** | Column list with types, nullability, PK/FK flags, last scan date |
| **Data Preview** | First 50 rows fetched live from the connected database |
| **Active Checks** | Validation types with available SQL templates for this data source |

---

## Execution History & Export

Every batch run (from AI Chat) is stored permanently and accessible from **Execution History**.

### Export formats

| Format | Endpoint | Output |
|---|---|---|
| **Excel (.xlsx)** | `GET /api/execution/:id/export?format=excel` | Two-sheet workbook: **Summary** (batch metadata, counts, duration) + **Rules** (all 11 columns, auto-fitted widths) |
| **PDF** | `GET /api/execution/:id/export?format=pdf` | A4 landscape; title, summary line, 9-column rule table with column headers repeated on every page |

Both buttons appear in the **Execution Results Dashboard** (accessible from AI Chat after a batch completes, and from Execution History).

---

## GitHub Repository Discovery

Connect any GitHub repository to automatically extract ETL transformation metadata without writing any code. Configuration is accessed from **Settings → GitHub Repositories**.

### Connecting a repository

1. Open **Settings** → **GitHub Repositories**.
2. Click **+ Connect Repository**.
3. Enter the repository URL and target branch (Display Name is optional).
4. Click **Save Configuration**.
5. Click **Test Connection** to verify access.

> No Personal Access Token (PAT) or username is required. GitHub access is configured at the server level via `GITHUB_API_BASE_URL` in `.env`.

### Discovering transformations

- **Discover Repository** — full scan: reads every supported file, extracts source → target table mappings and column-level transformations, stores everything in PostgreSQL.
- **Refresh Repository** — incremental: only processes files whose content has changed since the last scan (SHA-256 hash comparison). Deleted files are soft-deleted.

Scan progress (files scanned, mapping files, SQL/Python/dbt/Spark/SSIS/ADF counts) is displayed live and auto-refreshed every 2.5 seconds.

### Supported artifact types

| Type | Extensions / patterns |
|---|---|
| SQL | `.sql` — INSERT/SELECT/MERGE/CREATE AS SELECT |
| Python / PySpark | `.py` — `spark.read`, `df.write`, embedded `spark.sql()` |
| dbt | `models/**/*.sql`, `schema.yml` — `ref()`, `source()` macros |
| Spark jobs | `*spark*.py`, `*job*.py` |
| Stored procedures | `stored_procs/**/*.sql`, `procedures/**/*.sql` |
| SSIS packages | `.dtsx` |
| ADF pipelines | `adf/**/*.json`, `pipeline/**/*.json` |
| CSV / JSON / XML / Excel | LLM-assisted extraction for mapping documents |

### Security

- GitHub is **never** accessed at user-request runtime — all queries are served from PostgreSQL.
- The same file is **never** re-processed by the LLM unless its content changes (SHA-256 check).

---

## DDL Check

DDL Check validates that a target table's actual column structure in Snowflake or SQL Server matches the expected structure derived from transformation mapping documents in the connected Git repository.

### Triggering a DDL Check

Type any of the following in AI Chat:

```
validate DDL check in DIM_CUSTOMER table
DDL check for FACT_ORDERS
schema check on STG_TRANSACTIONS
table structure validation for DIM_CUSTOMERS
```

### How it works

```
1. Locate target table in metadata repository
2. Find all transformation_mappings where target_table = requested table
3. Mapping found?
     YES →  Source-vs-target audit (deterministic)
            a. Select authoritative mapping:
               - Excel files preferred over SQL / dbt scripts
               - Latest commit date wins when multiple Excel files exist
            b. For each expected column, resolve the expected data type:
               i.  source_database is a database name  →  query source INFORMATION_SCHEMA
               ii. transformation_expression present   →  detect CAST/CONVERT or ask LLM
               iii.source_database is a file path/URL  →  fetch file, infer type from data sample
            c. Compare expected vs actual, classify each column, emit full audit report
     NO  →  LLM structural analysis (fallback)
            The LLM receives the full table metadata (columns, types, nullability, PK/FK flags)
            and performs an independent DDL review: type appropriateness, naming conventions,
            missing audit columns, constraint coverage, and structural observations.
```

### File source support

When the transformation mapping document records a file as the source (rather than a database table), DDL Check fetches the file and infers column types automatically by sampling up to 200 rows.

| Location | How it is detected | Auth required |
|---|---|---|
| **GitHub** (relative path) | `source_database` has a file extension but no protocol — e.g. `data/customers.csv` | PAT stored in repository configuration |
| **GitHub** (absolute URL) | `source_database` starts with `https://github.com` or `https://raw.githubusercontent.com` | PAT stored in repository configuration |
| **SharePoint Online** | `source_database` contains `sharepoint.com` or `/sites/` | Azure App Registration — see setup below |
| **Local / network drive** | `source_database` is a Windows path (`C:\...`) or UNC path (`\\server\share\...`) | None (server must have read access) |

#### Supported file formats

| Format | Type inference |
|---|---|
| CSV / TSV | Parse all rows, sample first 200, detect integer / decimal / date / timestamp / boolean / varchar |
| Excel (.xlsx / .xls) | `xlsx` package (built-in dependency); read first sheet, sample first 200 data rows |
| JSON | Array of objects — infer schema from first 200 elements |
| JSONL | One JSON object per line — infer schema from first 200 lines |
| Parquet | Schema is embedded — read directly via `hyparquet` (optional — see below) |

#### Parquet support

Parquet type reading requires an optional package. Install it once per environment:

```powershell
cd backend
npm install hyparquet
```

Without the package the service logs a warning and marks the column type as unresolved — all other formats work with zero additional dependencies.

#### SharePoint setup

1. Open **Azure Portal → App Registrations → New registration**.
2. Choose **Accounts in this organizational directory only**.
3. Under **API permissions**, add `Microsoft Graph → Application permissions → Files.Read.All`.
4. Grant admin consent.
5. Create a **Client secret** under **Certificates & secrets**.
6. Add to `backend/.env`:

```env
SHAREPOINT_TENANT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
SHAREPOINT_CLIENT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
SHAREPOINT_CLIENT_SECRET=your-client-secret
```

### Status codes

| Status | Meaning |
|---|---|
| ✅ PASS | Column present, base type and length match |
| ✅ PRESENT | Column present but expected type could not be resolved |
| ❌ MISSING | Column defined in mapping but absent from the table |
| ⚠️ TYPE MISMATCH | Different base types (e.g. VARCHAR vs NUMBER) |
| ⚠️ LENGTH MISMATCH | Same base type, different length (e.g. VARCHAR(255) vs VARCHAR(500)) |
| ⚠️ PRECISION MISMATCH | Same numeric base type, different precision |
| ⚠️ SCALE MISMATCH | Same numeric base type, different scale |
| ⚠️ NULLABLE MISMATCH | Nullability flag differs between mapping and actual |
| ℹ️ NOT IN MAPPING | Column present in the table but absent from all mapping documents |

### Sample report

```
### DDL Check — `DIM_CUSTOMERS` — ❌ FAILED

**Mapping:** `dim_customer_mapping.xlsx`  |  **Repo:** etl-repo  |  **Last commit:** 2026-06-30

| Column | Expected Type | Actual Type | Nullable | PK | Status | Source | Source Column | Type Resolved Via |
|--------|--------------|-------------|----------|----|--------|--------|---------------|-------------------|
| CUSTOMER_ID | NUMBER(38,0) | NUMBER(38,0) | NO | ✓ | ✅ PASS | STG_CUSTOMERS | CUST_ID | source_db |
| CUSTOMER_NAME | VARCHAR(255) | VARCHAR(500) | YES | — | ⚠️ LENGTH MISMATCH | STG_CUSTOMERS | CUST_NM | source_db |
| SEGMENT_CODE | VARCHAR(10) | — | — | — | ❌ MISSING | customers.csv | SEG_CD | file_inferred |
| LOAD_DATE | — | DATE | NO | — | ℹ️ NOT IN MAPPING | — | — | — |

**Summary:** 1 ✅ PASS  |  1 ❌ MISSING  |  1 ⚠️ TYPE/LENGTH MISMATCH  |  0 ⚠️ NULLABLE MISMATCH  |  1 ℹ️ NOT IN MAPPING
```

The **Type Resolved Via** column shows how each expected type was determined:

| Value | Meaning |
|---|---|
| `source_db` | Queried source database INFORMATION_SCHEMA |
| `inferred` | Detected from CAST / CONVERT in the transformation expression |
| `file_inferred` | Sampled the source file and pattern-matched the type |
| `file_col_not_found` | File was fetched but the named source column was not found in it |
| `file_fetch_failed` | File could not be downloaded (wrong path, missing credentials, etc.) |
| `not_resolved` | No source column, no expression, and no file reference available |

---

## SQL Template Cache

When the AI generates SQL for a validation or transformation check it is stored in `validation_sql_templates` keyed by `(validation_type, database_type, transformation_logic)`. Subsequent identical requests reuse the cached template — no LLM call, no database round-trip.

Browse, search, activate/deactivate, and inspect templates from the **SQL Template Repository** tab.

---

## Runtime Execution Workflow

The application always orchestrates the full pipeline before invoking any skill. The order is fixed and cannot be short-circuited.

```
User Request
    |
    v
Metadata Repository
(Resolve Database, Schema, Tables, Columns)
    |
    v
Transformation Repository
(Resolve Source, Target, Mapping, File Locations)
    |
    v
SQL Template Repository
(Search reusable parameterized SQL)
    |
    v
SQL Found?
      +---------------+
      |               |
     Yes             No
      |               |
      v               v
Replace         Invoke LLM
Placeholders    Generate Parameterized SQL
      |               |
      |               v
      |       Store SQL Template
      |
      v
Invoke Appropriate Skill
      |
      v
Execute Validation
      |
      v
Display Results
```

The application is solely responsible for:

- Metadata resolution
- GitHub transformation lookup
- Source and target identification
- Database identification
- SQL template lookup
- Runtime placeholder replacement
- SQL template persistence
- Token tracking
- Execution metrics
- Invoking the correct skill

---

## Skill Library Execution Framework (Build on the Existing Implementation)

The GitHub Repository Discovery, Metadata Repository, Transformation Metadata Repository, and SQL Template Repository have already been implemented as described above. The Skill Library must build on top of these components and **must not duplicate their responsibilities**.

The application shall always orchestrate the complete execution workflow before invoking any skill as shown in the diagram above.

### Skill Library

A lightweight library of reusable enterprise validation skills. Each skill contains only the minimum instructions needed to perform its specific validation — prompt size is kept extremely small to minimise token usage.

The application invokes a skill only after the Metadata Repository, Transformation Repository, and SQL Template Repository have completed their respective lookups.

**If reusable SQL already exists** in `validation_sql_templates`: retrieve the parameterized SQL, replace all runtime placeholders, and pass the executable SQL directly to the skill.

**If reusable SQL does not exist**:
1. Invoke the LLM.
2. Generate parameterized SQL.
3. Store the parameterized SQL in `validation_sql_templates`.
4. Execute the current request.
5. Reuse the stored SQL for all future executions.

The Skill Library shall **never**:
- Query GitHub directly.
- Query the Metadata Repository directly.
- Search the SQL Template Repository directly.
- Perform repository discovery.
- Generate SQL if reusable SQL has already been supplied by the application.

### Available Skills

| Skill | Description |
|---|---|
| Source-to-Target Reconciliation | Compare source and target row-by-row for completeness and accuracy |
| Record Count Validation | Assert source and target record counts match within tolerance |
| Duplicate Validation | Detect duplicate keys or rows in source or target |
| Null Validation | Assert nullability rules on required columns |
| Primary Key Validation | Verify uniqueness and non-null constraints on PKs |
| Foreign Key Validation | Verify referential integrity between related tables |
| Referential Integrity Validation | Cross-system integrity checks |
| Data Type Validation | Assert that column data conforms to declared types |
| CDC Validation | Verify change data capture records are complete and ordered |
| Incremental Load Validation | Confirm incremental loads contain only new/changed records |
| Lookup Validation | Validate lookup/reference table joins return expected values |
| Aggregation Validation | Assert SUM/COUNT/AVG aggregations match expected results |
| DDL Validation | Compare actual DDL against expected DDL from repository |
| Schema Validation | Full schema comparison including types, lengths, constraints |
| Table Structure Validation | Column presence, order, and data type compatibility |
| Transformation Validation | Verify column-level transformation logic produces correct output |

### SQL-Based Skills

For CDC Validation, Incremental Load Validation, Lookup Validation, Aggregation Validation, DDL Validation, Schema Validation, and other SQL-driven validations:

1. The application retrieves reusable SQL from `validation_sql_templates`.
2. The SQL is supplied to the skill.
3. The skill executes the SQL and processes the results.
4. The skill never regenerates SQL that has already been supplied.

### Dataset Retrieval

The application retrieves datasets before invoking the skill. The skill receives ready-to-use datasets and remains completely independent of the underlying data source technology.

#### File → Database
- Resolve the file path from the Transformation Repository.
- Read the source file using Python (Pandas) or PySpark for large datasets.
- Resolve the target database and table from the Metadata Repository.
- Read the target data using the appropriate connector:
  - SQL Server → `pyodbc`
  - Snowflake → Snowflake Python Connector
  - PostgreSQL → `psycopg`

#### File → File
- Read both files using Python (Pandas) or PySpark.

#### Database → File
- Read the database table using the appropriate connector.
- Read the target file using Python (Pandas) or PySpark.

#### Database → Database
- Retrieve both datasets using their respective native connectors.

### Validation Responsibilities

The skills shall perform the following using Python (Pandas) or PySpark:

- Record Count Validation
- Matching Record Validation
- Source Orphan Detection
- Target Orphan Detection
- Duplicate Detection
- Transformation Validation
- Lookup Validation
- Aggregation Validation
- Business Rule Validation
- Data Difference Reporting

### Schema Validation

For DDL, Schema, or Table Structure Validation:

The application shall:
- Retrieve the expected schema from the Transformation Repository.
- Retrieve the actual schema from the Metadata Repository or connected database.

The skill shall compare and report differences across:

| Attribute | Checked |
|---|---|
| Columns | Yes |
| Data Types | Yes |
| Length | Yes |
| Precision | Yes |
| Scale | Yes |
| Nullability | Yes |
| Primary Keys | Yes |
| Foreign Keys | Yes |
| Unique Constraints | Yes |
| Default Values | Yes |
| Column Order | Yes (if applicable) |

### Execution Metrics

The application captures and displays the following for every execution:

| Metric | Description |
|---|---|
| Execution Start Time | Timestamp when the request was received |
| Execution End Time | Timestamp when results were returned |
| Total Execution Duration | Wall-clock time for the full pipeline |
| SQL Execution Time | Time spent executing against the database |
| Cache Hit / Cache Miss | Whether SQL was served from `validation_sql_templates` |
| SQL Template Reused | Yes / No |
| LLM Input Tokens | Tokens sent to the model (0 on cache hit) |
| LLM Output Tokens | Tokens received from the model (0 on cache hit) |
| Total Tokens Consumed | Sum of input + output tokens |
| Estimated Token Cost | Cost in USD based on model pricing |
| Overall Validation Status | Pass / Fail / Warning |

When a request is served entirely from the SQL Template Repository, the UI shall clearly display:

- **Cache Hit**
- **LLM Invoked: No**
- **LLM Token Usage: 0**

---

## Production Notes

- Rotate the Snowflake user to key-pair or OAuth; remove password auth.
- Use a dedicated Snowflake role with `SELECT`-only grants; never `ACCOUNTADMIN`.
- Replace the in-memory conversation buffer with a PostgreSQL session store keyed by user + session ID. The audit table (`data_quality_audit`) already captures every question, SQL, result, and timestamp.
- Set `GITHUB_MAX_FILE_SIZE_KB` to limit how large a file the connector will download (default 500 KB).
- Run the backend behind a reverse proxy (nginx / API Gateway) and add authentication before exposing to a wider audience.
