# Insurance ODS Overview and Technical Requirements

## Table of Contents

1. Overview
2. Scope and Data Domains
3. End-to-End Data Flow
4. Database Tables and Business Descriptions
5. Technical Requirements
6. Connection Configuration Template
7. Operational Run Commands
8. Non-Functional Requirements
9. Ownership and Support Model

## 1. Overview

The Insurance ODS (Operational Data Store) in this repository is a SQL Server based operational data platform for ingesting and standardizing insurance source files into curated business entities.

Pipeline pattern:

CSV Source Files -> Staging Tables (stg) -> ODS Target Tables (dbo)

Control and observability are implemented through ETL metadata and audit tables in the etl and dbo schemas.

Primary outcomes:

- Consistent customer, policy, risk, and claim datasets
- Row-level data quality rejection traceability
- Batch and file-level run observability
- Incremental upsert support through SQL MERGE
- Policy history tracking through temporal history behavior

## 2. Scope and Data Domains

Source entities:

- Risk Profiles
- Customers
- Policies
- Claims

Business domains supported:

- Underwriting
- Customer Operations
- Policy Administration
- Claims Operations and Finance
- Data Governance and Platform Operations

## 3. End-to-End Data Flow

1. Source files are placed in data/raw.
2. ETL validates, standardizes, and parses each source file.
3. Valid rows are staged into stg work tables.
4. Invalid rows are written to etl.Row_Rejection with reject reason and raw payload.
5. Staged rows are merged into dbo target tables.
6. Batch, file, and process metrics are written to audit/control tables.

Processing sequence (FK-safe order):

1. Risk Profiles
2. Customers
3. Policies
4. Claims

## 4. Database Tables and Business Descriptions

### 4.1 Control and Staging Layer

| Schema | Table | Business Description | Technical Purpose |
|---|---|---|---|
| etl | Batch_Run | Batch-level operational run ledger for tracking full and incremental loads. | Stores batch status, timings, run type, trigger identity, and errors. |
| etl | File_Run | File-level monitoring for each source feed processed under a batch. | Captures source file counts (in file, staged, valid, rejected), status, and error details. |
| etl | Row_Rejection | Data stewardship rejection queue for bad rows requiring remediation. | Stores business key, reject code, reject reason, and raw payload JSON. |
| stg | Risk_Profiles_Work | Validated risk profile landing area before publishing to ODS. | Typed staging table used for deterministic MERGE into dbo.Risk_Assessment_Profiles. |
| stg | Customers_Work | Validated customer landing area with standardized address components. | Typed staging table used for MERGE into dbo.Customer_Master. |
| stg | Policies_Work | Validated policy landing area with coverage and endorsement structures. | Typed staging table used for MERGE into dbo.Policy_Ledger. |
| stg | Claims_Work | Validated claims landing area with financial, geo, and payment structures. | Typed staging table used for MERGE into dbo.Claim_Register. |

### 4.2 Target ODS Layer

| Schema | Table | Business Description | Technical Purpose |
|---|---|---|---|
| dbo | Risk_Assessment_Profiles | Canonical risk profile record used by underwriting and risk analytics. | Stores normalized risk attributes and inspection JSON payloads. |
| dbo | Customer_Master | Golden customer profile used by policy and claims processes. | Stores standardized customer profile, addresses, and preference JSON fields. |
| dbo | Policy_Ledger | Core policy contract and lifecycle record for policy administration. | System-versioned table updated through MERGE for incremental changes. |
| dbo | Policy_Ledger_History | Historical record of policy changes for compliance and audit reviews. | Auto-maintained temporal history table for dbo.Policy_Ledger. |
| dbo | Claim_Register | Consolidated claim lifecycle and financial position record. | Stores claim operational fields, paid/expense/reserve values, and parsed JSON attributes. |
| dbo | Audit_Process_Log | Process execution history for operational support and controls. | Stores per-process run status, processed/rejected counts, start/end times, and errors. |

### 4.3 Source to Target Entity Mapping (Business View)

| Source File | Staging Table | Target Table | Business Outcome |
|---|---|---|---|
| Risk_Profiles_Source.csv | stg.Risk_Profiles_Work | dbo.Risk_Assessment_Profiles | Accurate, validated risk profiles for underwriting decisions. |
| Customers_Source.csv | stg.Customers_Work | dbo.Customer_Master | Trusted customer master for all downstream insurance operations. |
| Policies_Source.csv | stg.Policies_Work | dbo.Policy_Ledger | Current and historical policy lifecycle visibility. |
| Claims_Source.csv | stg.Claims_Work | dbo.Claim_Register | Financially consistent claim records for claims and finance teams. |

## 5. Technical Requirements

### 5.1 Platform Requirements

- Operating system: Windows (validated in this workspace)
- Database engine: Microsoft SQL Server
- Python: 3.12+
- ODBC driver: ODBC Driver 17 or 18 for SQL Server

### 5.2 Python Dependencies

Core packages used in ETL scripts:

- pandas
- sqlalchemy
- pyodbc
- openpyxl (for generated Excel mapping artifacts)

Install command:

- pip install -r requirements.txt

### 5.3 Database Requirements

- Database name: insurance-db
- Schemas required: etl, stg, dbo
- Write access required for ETL service user on etl and stg schemas
- MERGE permissions required on dbo target tables
- Temporal table support required for policy history behavior

### 5.4 Data Quality Rule Categories

- Mandatory key and uniqueness checks
- Foreign key existence checks across entities
- Enumerated value checks for statuses and flags
- Pattern checks (IDs, codes, email format)
- Range and sign checks for numeric fields
- Date consistency checks
- Semi-structured field parsing into JSON

## 6. Connection Configuration Template

Use the following template for application-level SQL Server configuration:

SQLSERVER_HOST=sqlserver.company.com
SQLSERVER_PORT=1433
SQLSERVER_DATABASE=SalesDB
SQLSERVER_USERNAME=etl_user
SQLSERVER_PASSWORD=YourPassword
SQLSERVER_SCHEMA=dbo
SQLSERVER_DRIVER=ODBC Driver 18 for SQL Server
SQLSERVER_ENCRYPT=true
SQLSERVER_TRUST_SERVER_CERTIFICATE=true

Repository-specific values currently used:

- SQLSERVER_HOST=logic-server-681700.database.windows.net
- SQLSERVER_DATABASE=insurance-db
- SQLSERVER_SCHEMA=dbo

## 7. Operational Run Commands

Connection check:

- py -3.12 src/check_sqlserver_connection.py --server logic-server-681700.database.windows.net --database insurance-db --check-write

Run FULL:

- py -3.12 src/run_etl_with_logs.py --run-type FULL --data-dir data/raw

Run INCREMENTAL:

- py -3.12 src/run_etl_with_logs.py --run-type INCREMENTAL --data-dir data/raw

Post-run verification:

- py -3.12 src/verify_post_run.py --run-type INCREMENTAL

Reverse ETL run (DB to file):

- py -3.12 src/run_export_with_logs.py --run-type FULL --output-dir data/export --row-limit 10000

Reverse ETL verification:

- py -3.12 src/verify_export_reporting.py --run-type FULL --output-dir data/export

## 8. Non-Functional Requirements

- Reliability: Batch and file-level status tracking with error capture
- Traceability: Row-level rejection payloads for replay and root-cause analysis
- Performance: Chunked inserts and SQL MERGE based incremental updates
- Auditability: Process audit logs and temporal history for policy changes
- Data governance: Explicit reject codes and business key-level error visibility

## 9. Ownership and Support Model

- Source data contract ownership: upstream domain systems
- ETL code and orchestration ownership: data engineering
- Data quality remediation ownership: data stewardship plus source owners
- Consumer SLA ownership: analytics and platform operations

This document is intended for onboarding, business communication, and production support handoff.
