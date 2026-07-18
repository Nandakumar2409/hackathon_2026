# Insurance ODS Data Flow and Table Specification Guide

## 1) Executive Summary

You are correct about the pipeline pattern:

CSV source files -> SQL Server staging layer -> SQL Server ODS target tables

Both staging and target layers are in the same SQL Server database, insurance-db, but logically separated by schema and usage:

- Source landing and batch orchestration: stg and etl schemas
- Curated operational data store: dbo schema

This design supports:

- Initial full load
- Day-to-day incremental load
- DQ rejection traceability
- Controlled upserts with SQL MERGE
- Temporal history for policy changes via system-versioned table behavior

The repository now also supports an independent reverse ETL use case:

- SQL Server reporting tables -> local CSV files (`data/export`)
- Separate runner, logs, and verification scripts so file-to-db and db-to-file executions do not impact each other

---

## 2) End-to-End Data Flow

### 2.1 High-level flow

1. External source files are prepared in data/raw.
2. Python ETL reads each CSV and applies parsing, validation, and type normalization.
3. Valid records are loaded into stg work tables with Batch_ID.
4. Invalid records are written to etl.Row_Rejection with rejection reason and raw payload.
5. SQL MERGE upserts records from stg work tables into dbo ODS target tables.
6. Batch and file execution metrics are written to etl.Batch_Run, etl.File_Run, and dbo.Audit_Process_Log.

### 2.2 Processing order (foreign key safe)

1. Risk profiles
2. Customers
3. Policies
4. Claims

This order ensures parent keys are available before child entities are merged.

### 2.3 Reverse ETL flow (independent)

1. SQL reporting tables in `dbo` are generated/refreshed.
2. Reporting rows are exported to local CSV files under `data/export`.
3. Export-level run telemetry is recorded in `etl.Batch_Run`, `etl.File_Run`, and `dbo.Audit_Process_Log` using `REVEXP_` process names.
4. Output verification compares SQL row counts against generated CSV files.

---

## 3) Physical Artifacts by Layer

## 3.1 Source Files (CSV)

Location: data/raw

1. Risk_Profiles_Source.csv
2. Customers_Source.csv
3. Policies_Source.csv
4. Claims_Source.csv

Business role:

- Provide operational transactional feed and change feed input.
- Carry test markers for DQ simulation and data quality certification.

Important source characteristics:

- Uppercase headers
- UTF-8 encoded
- Contains semi-structured fields that require transformation into valid JSON for target constraints

---

## 3.2 Staging and Control Layer (SQL Server)

Schema: etl

### A) etl.Batch_Run

Purpose:

- Batch-level orchestration and monitoring.

Business use case:

- Answer questions like which runs failed, when run started/ended, and who triggered it.

Key fields:

- Batch_ID: unique batch surrogate key
- Batch_Name: human-readable run identifier
- Run_Type: FULL or INCREMENTAL
- Status: STARTED, SUCCESS, FAILED, PARTIAL
- Started_At, Ended_At
- Error_Message

### B) etl.File_Run

Purpose:

- Per-file run telemetry for each batch.

Business use case:

- Operational SLA tracking and auditability for each source entity.

Key fields:

- File_Run_ID, Batch_ID
- Source_File_Name
- Source_Table_Name
- Records_In_File
- Records_Staged
- Records_Valid
- Records_Rejected
- Status
- Error_Message

### C) etl.Row_Rejection

Purpose:

- Row-level rejection ledger for DQ and referential errors.

Business use case:

- Root-cause analysis by data stewardship team.
- Replay strategy for corrected rows.

Key fields:

- Batch_ID
- Source_Table_Name
- Business_Key
- Reject_Code
- Reject_Reason
- Raw_Payload_JSON

Schema: stg

### D) stg.Risk_Profiles_Work

Purpose:

- Typed staging for valid risk profile records.

Business use case:

- Isolated intermediate table for deterministic MERGE into dbo.Risk_Assessment_Profiles.

### E) stg.Customers_Work

Purpose:

- Typed staging for valid customer records.

Business use case:

- Enforces parsed address and JSON-ready demographics/preferences before master merge.

### F) stg.Policies_Work

Purpose:

- Typed staging for valid policy records.

Business use case:

- Drives upsert into temporal policy ledger while preserving SQL Server history behavior.

### G) stg.Claims_Work

Purpose:

- Typed staging for valid claim records.

Business use case:

- Ensures financial and geo-location DQ checks pass before merge into claim register.

---

## 3.3 Target ODS Layer (SQL Server dbo schema)

### 1) dbo.Risk_Assessment_Profiles

Business perspective:

- Underwriting and risk lookup entity for customer profiling and downstream risk analytics.

Operational role:

- Stores normalized risk signals and transformed JSON risk attribute payloads.

### 2) dbo.Customer_Master

Business perspective:

- Golden operational customer record for policy and claim linkage.

Operational role:

- Stores parsed mailing/residence addresses and customer-level JSON structures.

### 3) dbo.Policy_Ledger

Business perspective:

- Core policy contract ledger and status lifecycle table.

Operational role:

- System-versioned temporal table that captures policy state changes over time automatically.

### 4) dbo.Policy_Ledger_History

Business perspective:

- Historical compliance and forensic trail of all policy attribute changes.

Operational role:

- SQL Server managed history table populated automatically by system-versioning.

### 5) dbo.Claim_Register

Business perspective:

- Financial loss and claims operations table for claim lifecycle and reserve monitoring.

Operational role:

- Stores normalized claim details, parsed loss address and JSON payment and asset details.

### 6) dbo.Audit_Process_Log

Business perspective:

- Process execution journal for compliance and platform reliability.

Operational role:

- Captures processed count, rejected count, status, and error details per logical process step.

---

## 4) Transformation Logic by Entity

## 4.1 Risk Profiles Flow

Source: Risk_Profiles_Source.csv

Target table: dbo.Risk_Assessment_Profiles

Main transformations:

1. Numeric casting:
- UNDERWRITING_SCORE, GEO_RISK_SCORE, PRIOR_CLAIMS_COUNT, PRIOR_CLAIMS_AMT, YEARS_DRIVING_EXP, MVR_VIOLATIONS, PROPERTY_AGE_YEARS, PROTECTION_CLASS

2. Date casting:
- EFFECTIVE_DATE, EXPIRATION_DATE, LAST_REVIEW_DATE

3. Semi-structured parsing:
- RISK_ATTRIBUTES_SER -> Risk_Attributes_JSON
- INSPECTION_RESULTS_SER -> Inspection_Results_JSON

4. Validation rules:
- enumerations for RISK_TIER and DUI_FLAG
- territory and reviewer pattern checks
- value range checks
- expiration date greater than effective date
- valid customer reference (current file or existing target)

Reject outcomes:

- Failed rows written to etl.Row_Rejection with code ERR_RISK_DQ.

Merge strategy:

- MERGE by Risk_Profile_ID
- insert new rows
- update changed rows

---

## 4.2 Customers Flow

Source: Customers_Source.csv

Target table: dbo.Customer_Master

Main transformations:

1. Date and age check:
- DATE_OF_BIRTH parse
- age must be at least 18

2. Address parsing:
- MAILING_ADDRESS split into street, city, state, zip, country
- RESIDENCE_ADDRESS split into street, city, state, zip, country

3. Semi-structured parsing:
- DEMOGRAPHICS_KV -> Demographics_JSON
- COMMUNICATION_PREFS -> Communication_Prefs_JSON

4. Validation rules:
- gender, segment, account status enum checks
- email regex pattern
- risk profile foreign key check
- complete address parts required

Reject outcomes:

- Failed rows written to etl.Row_Rejection with code ERR_CUSTOMER_DQ.

Merge strategy:

- MERGE by Customer_ID
- insert new rows
- update changed rows

---

## 4.3 Policies Flow

Source: Policies_Source.csv

Target table: dbo.Policy_Ledger

Main transformations:

1. Date casting:
- EFFECTIVE_DATE, EXPIRATION_DATE, ISSUE_DATE, CANCELLATION_DATE

2. Numeric casting:
- TERM_MONTHS, GROSS_WRITTEN_PREM, NET_PREMIUM, POLICY_TAX, COMMISSION_AMT, COMMISSION_PCT, RENEWAL_COUNT

3. Semi-structured parsing:
- COVERAGE_DETAILS_SER -> Coverage_Details_JSON
- ENDORSEMENTS_HIST -> Endorsements_Hist_JSON

4. Validation rules:
- LOB, status, lifecycle, payment plan, billing method enum checks
- broker and underwriter pattern checks
- financial non-negative checks
- term months in allowed values
- expiration date greater than effective date
- customer foreign key check

Reject outcomes:

- Failed rows written to etl.Row_Rejection with code ERR_POLICY_DQ.

Merge strategy:

- MERGE by Policy_ID
- insert new rows
- update changed rows
- updates trigger temporal history row creation in dbo.Policy_Ledger_History automatically

---

## 4.4 Claims Flow

Source: Claims_Source.csv

Target table: dbo.Claim_Register

Main transformations:

1. Date casting:
- DATE_OF_LOSS, DATE_REPORTED, DATE_CLOSED

2. Numeric casting:
- PAID_LOSS_AMT, PAID_EXPENSE_AMT, OUTSTANDING_RESERVE, TOTAL_INCURRED, DEDUCTIBLE_APPLIED, SUBROGATION_AMT, FAULT_PERCENTAGE

3. Address and geospatial parsing:
- LOSS_LOCATION split into street, city, state, zip, latitude, longitude

4. Semi-structured parsing:
- CLAIM_PAYMENTS_SER -> Claim_Payments_JSON
- VEHICLE_PROPERTY_SER -> Vehicle_Property_JSON

5. Validation rules:
- date reported must be on or after date of loss
- enum checks on claim status, loss type, claimant type, flags
- financial non-negative checks
- total incurred must equal paid loss plus paid expense plus reserve
- adjuster pattern check
- policy and customer FK checks
- valid geolocation extraction

Reject outcomes:

- Failed rows written to etl.Row_Rejection with code ERR_CLAIM_DQ.

Merge strategy:

- MERGE by Claim_ID
- insert new rows
- update changed rows

---

## 5) Full Load vs Incremental Load Behavior

### Full load

Use when target is empty or complete refresh is desired.

Behavior:

- All valid source rows stage and merge.
- Most records result in inserts.

### Incremental load

Use for day-to-day operation.

Behavior:

- Only rows present in source files are processed.
- New keys become inserts.
- Existing keys with changed values become updates.
- Unchanged keys are skipped by MERGE match condition.

---

## 6) Business Use Cases by Consumer Team

### Underwriting team

Uses:

- Risk tier distribution
- catastrophe exposure analysis
- underwriting score monitoring

Primary tables:

- dbo.Risk_Assessment_Profiles
- dbo.Customer_Master

### Customer operations team

Uses:

- active and suspended customer tracking
- communication preference operations

Primary tables:

- dbo.Customer_Master

### Policy administration team

Uses:

- policy lifecycle transition tracking
- policy premium and commission analysis
- audit of policy changes over time

Primary tables:

- dbo.Policy_Ledger
- dbo.Policy_Ledger_History

### Claims operations and finance team

Uses:

- claims reserve adequacy
- incurred loss tracking
- fraud and SIU referral monitoring

Primary tables:

- dbo.Claim_Register

### Data governance and platform team

Uses:

- ingestion observability
- rejection trend analysis
- run reliability and SLA compliance

Primary tables:

- dbo.Audit_Process_Log
- etl.Batch_Run
- etl.File_Run
- etl.Row_Rejection

---

## 7) Data Quality and Observability Model

DQ visibility is available in two layers:

1. Process-level metrics
- dbo.Audit_Process_Log
- etl.Batch_Run
- etl.File_Run

2. Row-level explainability
- etl.Row_Rejection with code, reason, key and raw payload

Recommended operational KPI examples:

- rejection rate by entity and day
- top reject codes by volume
- average batch completion duration
- percentage of rows updated versus inserted

---

## 8) Suggested Operating Procedure

1. Place daily files in data/raw with standard names.
2. Execute ETL with INCREMENTAL mode.
3. Review etl.File_Run counts for staged, valid, rejected.
4. Investigate etl.Row_Rejection for any high-volume reject patterns.
5. Confirm business counts in dbo target tables.

---

## 9) Ownership and Handoff Notes

Recommended ownership model:

- Source feed contract: upstream domain systems
- ETL code and control tables: data engineering
- DQ reject remediation: data stewardship and source owners
- Consumer reporting SLA: analytics and platform operations

This document is intended as the baseline architecture note for cross-team onboarding, production support, and audit handoff.
