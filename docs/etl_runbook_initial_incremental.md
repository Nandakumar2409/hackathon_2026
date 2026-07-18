# ETL Runbook: Initial and Incremental Loads

## 1. Purpose

This runbook provides the standard operating procedure to:

1. Run initial (FULL) loads
2. Run day-to-day incremental (INCREMENTAL) loads
3. Validate expected data flow and outcomes
4. Backtrack failures quickly when results are not as expected

It is designed for operational handoff and repeatable support.

---

## 2. Expected Data Flow

Planned flow is:

1. CSV source files in data/raw
2. Python ETL processing and DQ validation
3. Valid rows to staging work tables (stg schema)
4. Invalid rows to rejection ledger (etl.Row_Rejection)
5. SQL MERGE from staging to target ODS tables (dbo schema)
6. Batch and process audit updates (etl.Batch_Run, etl.File_Run, dbo.Audit_Process_Log)

FK-safe processing order:

1. Risk profiles
2. Customers
3. Policies
4. Claims

---

## 3. Required Files and Paths

### Source files (required)

1. data/raw/Risk_Profiles_Source.csv
2. data/raw/Customers_Source.csv
3. data/raw/Policies_Source.csv
4. data/raw/Claims_Source.csv

### Core scripts

1. src/etl_incremental_upsert.py
2. src/run_etl_with_logs.py
3. src/verify_post_run.py
4. src/check_sqlserver_connection.py

### Logs generated at project root

1. etl_run_out.log
2. etl_run_err.log

---

## 4. Pre-Run Checklist

Run these checks before FULL or INCREMENTAL execution.

1. Python runtime
- Use Python 3.12

2. Dependencies
- Install from requirements.txt

3. SQL connectivity
- Confirm database access and write check using src/check_sqlserver_connection.py

4. Database readiness
- Confirm insurance-db exists
- Confirm required dbo, etl, and stg tables exist

5. Source file readiness
- All 4 source CSV files present
- Headers intact
- Expected encoding UTF-8

---

## 5. Initial Load (FULL)

Use this for first-time load or controlled re-initialization.

### Step 1: Run ETL with log capture

Command:

py -3.12 src/run_etl_with_logs.py --run-type FULL --data-dir data/raw

### Step 2: Verify run and counts

Command:

py -3.12 src/verify_post_run.py --run-type FULL

### Expected result

1. Latest batch status is SUCCESS
2. Audit rows show 4 processes with SUCCESS
3. Target tables have non-zero counts (subject to DQ rejection)
4. etl_run_out.log and etl_run_err.log exist and include start/end markers

---

## 6. Incremental Load (INCREMENTAL)

Use this for daily/periodic delta loads.

### Step 1: Prepare incremental source files

Files should include:

1. New keys to be inserted
2. Existing keys with changed attributes to be updated

### Step 2: Run ETL with log capture

Command:

py -3.12 src/run_etl_with_logs.py --run-type INCREMENTAL --data-dir data/raw

Optional append mode:

py -3.12 src/run_etl_with_logs.py --run-type INCREMENTAL --data-dir data/raw --append

### Step 3: Verify run

Command:

py -3.12 src/verify_post_run.py --run-type INCREMENTAL

### Expected result

1. Latest INCREMENTAL batch status is SUCCESS
2. Audit shows processed and rejected counts for all 4 entities
3. Target counts are stable/increasing according to incoming deltas
4. Policy updates are tracked in dbo.Policy_Ledger_History automatically

---

## 7. How to Verify Load Quality

Primary verification layers:

1. Process-level status
- etl.Batch_Run
- etl.File_Run
- dbo.Audit_Process_Log

2. Row-level rejection diagnostics
- etl.Row_Rejection

3. Data-level counts
- dbo.Risk_Assessment_Profiles
- dbo.Customer_Master
- dbo.Policy_Ledger
- dbo.Claim_Register

The script src/verify_post_run.py consolidates all of the above into one JSON report.

---

## 8. Backtracking Guide (When Result Is Not Expected)

Use this exact order to backtrack quickly.

### A. Batch status not SUCCESS

Check:

1. etl.Batch_Run latest row
2. Error_Message in batch row

Action:

1. If PARTIAL or FAILED, identify failing process from dbo.Audit_Process_Log

### B. One process failed (Risk, Customer, Policy, or Claim)

Check:

1. dbo.Audit_Process_Log Error_Message for that Process_Name
2. etl.File_Run row for that source table
3. etl_run_err.log tail for stack trace

Action:

1. Fix schema/type mismatch or parsing issue
2. Re-run same run-type

### C. Process SUCCESS but low processed counts

Check:

1. dbo.Audit_Process_Log Records_Rejected
2. etl.Row_Rejection for top Reject_Code

Action:

1. Inspect source quality issues
2. Correct source rows and rerun

### D. Downstream entities loaded as zero

Typical cause:

1. Upstream parent entity failed or rejected heavily causing FK-based filtering

Action:

1. Verify upstream process first in order: Risk -> Customer -> Policy -> Claim
2. Rerun after upstream correction

### E. Logs missing or empty

Check:

1. Use src/run_etl_with_logs.py instead of direct etl script execution
2. Confirm write permission in project root

---

## 9. Standard Recovery Procedure

If a run is partially loaded or suspicious:

1. Do not manually edit target tables unless required by incident policy
2. Capture current evidence:
- etl_run_out.log
- etl_run_err.log
- verify_post_run output
3. Fix root cause
4. Re-run with same run type
5. Re-verify with src/verify_post_run.py

---

## 10. Operational Command Reference

### Connection check

py -3.12 src/check_sqlserver_connection.py --server logic-server-681700.database.windows.net --database insurance-db --check-write

### FULL run

py -3.12 src/run_etl_with_logs.py --run-type FULL --data-dir data/raw

### Verify FULL

py -3.12 src/verify_post_run.py --run-type FULL

### INCREMENTAL run

py -3.12 src/run_etl_with_logs.py --run-type INCREMENTAL --data-dir data/raw

### Verify INCREMENTAL

py -3.12 src/verify_post_run.py --run-type INCREMENTAL

---

## 11. Success Criteria Summary

A run is accepted as healthy when all are true:

1. Batch status = SUCCESS
2. All four process audit entries = SUCCESS
3. Processed and rejected counts look reasonable for source quality
4. Target counts align with business expectation
5. Logs contain complete start/end markers and no unhandled stack traces

This runbook should be used as the baseline support document for future operational runs and cross-team troubleshooting.

---

## 12. Reverse ETL (DB to File)

This repository also supports an independent reverse ETL pipeline for reporting exports.

Commands:

1. Run reverse ETL export

py -3.12 src/run_export_with_logs.py --run-type FULL --output-dir data/export --row-limit 10000

2. Verify reverse ETL output

py -3.12 src/verify_export_reporting.py --run-type FULL --output-dir data/export

Outputs:

1. data/export/claims_leakage_fraud_signals.csv
2. data/export/customer360_retention.csv
3. data/export/underwriting_portfolio_quality.csv
4. data/export/insurance_reporting_combined.csv
