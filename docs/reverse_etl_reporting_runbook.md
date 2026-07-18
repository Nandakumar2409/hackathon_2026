# Reverse ETL Reporting Runbook (DB to File)

## Purpose
Run an independent SQL-to-CSV reporting pipeline without impacting the existing file-to-db ETL flow.

## Independence Guarantees
1. Separate orchestrator script: `src/export_reporting_to_csv.py`
2. Separate run wrapper and logs: `src/run_export_with_logs.py`, `export_run_out.log`, `export_run_err.log`
3. Separate target output path: `data/export`
4. Distinct process names prefixed with `REVEXP_` in audit logs
5. No mutations to source raw files in `data/raw`

## Pre-check
Run SQL connection check:

python src/check_sqlserver_connection.py --server logic-server-681700.database.windows.net --database insurance-db --check-write

## Run FULL Export (default)

python src/run_export_with_logs.py --run-type FULL --output-dir data/export --row-limit 10000

## Run INCREMENTAL-Compatible Mode

python src/run_export_with_logs.py --run-type INCREMENTAL --output-dir data/export --row-limit 10000

Note: Current implementation refreshes report tables in full mode but keeps incremental interface for future checkpoint-based extension.

## Verify Export

python src/verify_export_reporting.py --run-type FULL --output-dir data/export

## Expected Outputs
1. data/export/claims_leakage_fraud_signals.csv
2. data/export/customer360_retention.csv
3. data/export/underwriting_portfolio_quality.csv
4. data/export/insurance_reporting_combined.csv

## Troubleshooting
1. Timeout (`Msg -2`): increase client query timeout and retry using batched workflows.
2. Login/database failure: confirm `MSSQL_ODBC_CONN` points to `insurance-db` and valid SQL login.
3. Partial status: inspect `export_run_err.log` and `dbo.Audit_Process_Log` rows with `REVEXP_%` process names.
4. Row count mismatch: run `src/verify_export_reporting.py` and compare SQL counts vs CSV counts.
