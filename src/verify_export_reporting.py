import argparse
import json
from pathlib import Path
from typing import Dict, List, Optional

import pandas as pd
from sqlalchemy import text

from common_sql_utils import build_engine


REPORT_TABLES = [
    ("Claims Leakage & Fraud Signals", "dbo.Rpt_Claims_Leakage_Fraud", "claims_leakage_fraud_signals.csv"),
    ("Customer 360 Retention", "dbo.Rpt_Customer360_Retention", "customer360_retention.csv"),
    ("Underwriting Portfolio Quality", "dbo.Rpt_Underwriting_Portfolio_Quality", "underwriting_portfolio_quality.csv"),
]


def latest_export_batch(engine, run_type: Optional[str]) -> Optional[Dict]:
    sql = """
    SELECT TOP 1
        Batch_ID,
        Batch_Name,
        Run_Type,
        Status,
        Started_At,
        Ended_At,
        Error_Message
    FROM etl.Batch_Run
    WHERE Batch_Name LIKE 'REPORT_EXPORT_%'
      AND (:run_type IS NULL OR Run_Type = :run_type)
    ORDER BY Batch_ID DESC
    """
    with engine.connect() as conn:
        row = conn.execute(text(sql), {"run_type": run_type}).mappings().first()
        return dict(row) if row else None


def report_table_counts(engine) -> List[Dict]:
    sql = """
    SELECT 'dbo.Rpt_Claims_Leakage_Fraud' AS TableName, COUNT(1) AS Cnt FROM dbo.Rpt_Claims_Leakage_Fraud
    UNION ALL SELECT 'dbo.Rpt_Customer360_Retention', COUNT(1) FROM dbo.Rpt_Customer360_Retention
    UNION ALL SELECT 'dbo.Rpt_Underwriting_Portfolio_Quality', COUNT(1) FROM dbo.Rpt_Underwriting_Portfolio_Quality
    """
    with engine.connect() as conn:
        return [dict(r) for r in conn.execute(text(sql)).mappings().all()]


def csv_counts(output_dir: Path) -> List[Dict]:
    rows: List[Dict] = []
    for report_name, _, csv_name in REPORT_TABLES:
        f = output_dir / csv_name
        if f.exists():
            df = pd.read_csv(f)
            rows.append({"report": report_name, "csv_file": str(f), "exists": True, "rows": int(len(df))})
        else:
            rows.append({"report": report_name, "csv_file": str(f), "exists": False, "rows": 0})

    combined = output_dir / "insurance_reporting_combined.csv"
    if combined.exists():
        cdf = pd.read_csv(combined)
        rows.append({"report": "Combined", "csv_file": str(combined), "exists": True, "rows": int(len(cdf))})
    else:
        rows.append({"report": "Combined", "csv_file": str(combined), "exists": False, "rows": 0})

    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify reverse ETL SQL-to-CSV export status.")
    parser.add_argument("--run-type", choices=["FULL", "INCREMENTAL"], default=None)
    parser.add_argument("--output-dir", default="data/export")
    args = parser.parse_args()

    engine = build_engine()
    batch = latest_export_batch(engine, args.run_type)
    if not batch:
        print(json.dumps({"status": "FAILED", "message": "No matching REPORT_EXPORT batch found."}, indent=2, default=str))
        return 1

    sql_counts = report_table_counts(engine)
    file_counts = csv_counts(Path(args.output_dir))

    sql_lookup = {r["TableName"]: int(r["Cnt"]) for r in sql_counts}
    mismatch = []
    table_to_csv = {
        "dbo.Rpt_Claims_Leakage_Fraud": "claims_leakage_fraud_signals.csv",
        "dbo.Rpt_Customer360_Retention": "customer360_retention.csv",
        "dbo.Rpt_Underwriting_Portfolio_Quality": "underwriting_portfolio_quality.csv",
    }
    for table_name, csv_name in table_to_csv.items():
        csv_row = next((r for r in file_counts if Path(r["csv_file"]).name == csv_name), None)
        csv_rows = 0 if not csv_row else int(csv_row["rows"])
        if sql_lookup.get(table_name, 0) != csv_rows:
            mismatch.append({"table": table_name, "sql_rows": sql_lookup.get(table_name, 0), "csv_rows": csv_rows})

    summary = {
        "status": "PASSED" if batch["Status"] == "SUCCESS" and not mismatch else "ATTENTION",
        "batch": batch,
        "sql_table_counts": sql_counts,
        "csv_counts": file_counts,
        "count_mismatch": mismatch,
    }

    print(json.dumps(summary, indent=2, default=str))
    return 0 if summary["status"] == "PASSED" else 2


if __name__ == "__main__":
    raise SystemExit(main())
