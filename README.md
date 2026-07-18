# hackathon_2026

## Snowflake Data Quality Copilot

React + Express platform for metadata-driven data quality validation, ETL transformation discovery, and AI-assisted SQL generation. Connects to Snowflake and SQL Server for live query execution, stores all metadata in PostgreSQL, and uses Claude as the reasoning engine.

## Architecture

```
React UI -> Express API -> Claude tool loop -> Snowflake / SQL Server -> Claude explanation
		      <->
	      PostgreSQL (metadata, audit, caches, GitHub discovery)
```

## Modules

| Module | Description |
|---|---|
| **AI Chat** | Ask data quality questions; Claude queries Snowflake/SQL Server and explains results |
| **Metadata Discovery** | Scan connected databases; explore schemas, tables, and columns |
| **GitHub Discovery** | Connect a GitHub repo; automatically extract ETL transformation mappings from SQL, Python, dbt, SSIS, ADF, and Spark files |
| **Data Validation** | Browse and reuse generated SQL validation templates |
| **Execution History** | Review past validation runs and audit records |

## Prerequisites

- Node.js 18+
- PostgreSQL 14+
- Snowflake account (optional - SQL Server only is also supported)
- GitHub Personal Access Token (optional - only needed for private repos)
- Anthropic API key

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

# GitHub connector (optional overrides)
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

The script is idempotent - safe to re-run after upgrades.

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

## GitHub Repository Discovery

Connect any GitHub repository to automatically extract ETL transformation metadata without writing any code.

### Connecting a repository

1. Click **GitHub Discovery** in the left nav.
2. Click **+ Connect Repository**.
3. Enter the repository URL (HTTPS or SSH format), an optional PAT for private repos, and the target branch.
4. Click **Save Configuration**.
5. Click **Test Connection** to verify access.

### Discovering transformations

- **Discover Repository** - full scan: reads every supported file, extracts source -> target table mappings and column-level transformations, stores everything in PostgreSQL.
- **Refresh Repository** - incremental: only processes files whose content has changed since the last scan (SHA-256 hash comparison). Deleted files are soft-deleted.

Scan progress (files scanned, mapping files, SQL/Python/dbt/Spark/SSIS/ADF counts) is displayed live and auto-refreshed every 2.5 seconds.

### Supported artifact types

| Type | Extensions / patterns |
|---|---|
| SQL | `.sql` - INSERT/SELECT/MERGE/CREATE AS SELECT |
| Python / PySpark | `.py` - `spark.read`, `df.write`, embedded `spark.sql()` |
| dbt | `models/**/*.sql`, `schema.yml` - `ref()`, `source()` macros |
| Spark jobs | `*spark*.py`, `*job*.py` |
| Stored procedures | `stored_procs/**/*.sql`, `procedures/**/*.sql` |
| SSIS packages | `.dtsx` |
| ADF pipelines | `adf/**/*.json`, `pipeline/**/*.json` |
| CSV / JSON / XML / Excel | LLM-assisted extraction for mapping documents |

### Security

- PATs are stored in PostgreSQL but **never** returned in any API response, logged, or forwarded to the AI.
- GitHub is **never** accessed at user-request runtime - all queries are served from PostgreSQL.
- The same file is **never** re-processed by the LLM unless its content changes.

## SQL Template Cache

When the AI generates SQL for a validation or transformation check it is stored in `validation_sql_templates` keyed by `(validation_type, database_type, transformation_logic)`. Subsequent identical requests reuse the cached template - no LLM call, no Snowflake round-trip.

Browse, search, and manage templates from the **Data Validation** tab.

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

A lightweight library of reusable enterprise validation skills. Each skill contains only the minimum instructions needed to perform its specific validation - prompt size is kept extremely small to minimise token usage.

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

#### File -> Database
- Resolve the file path from the Transformation Repository.
- Read the source file using Python (Pandas) or PySpark for large datasets.
- Resolve the target database and table from the Metadata Repository.
- Read the target data using the appropriate connector:
  - SQL Server -> `pyodbc`
  - Snowflake -> Snowflake Python Connector
  - PostgreSQL -> `psycopg`

#### File -> File
- Read both files using Python (Pandas) or PySpark.

#### Database -> File
- Read the database table using the appropriate connector.
- Read the target file using Python (Pandas) or PySpark.

#### Database -> Database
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