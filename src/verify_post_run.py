import argparse
import json
import os
from pathlib import Path
from typing import Dict, List, Optional
from urllib.parse import quote_plus

from sqlalchemy import create_engine, text


def build_engine():
    conn_str = os.getenv(
        "MSSQL_ODBC_CONN",
        "DRIVER={ODBC Driver 17 for SQL Server};"
        "SERVER=logic-server-681700.database.windows.net;"
        "DATABASE=insurance-db;"
        "UID=kamaleshwaran_kandhasamy;"
        "PWD=Curdrice@681700;"
        "Encrypt=yes;"
        "TrustServerCertificate=yes;",
    )
    return create_engine(f"mssql+pyodbc:///?odbc_connect={quote_plus(conn_str)}", future=True, pool_pre_ping=True)


def tail_lines(file_path: Path, n: int = 20) -> List[str]:
    if not file_path.exists():
        return []
    lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    return lines[-n:]


def latest_batch(engine, run_type: Optional[str]) -> Optional[Dict]:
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
    WHERE (:run_type IS NULL OR Run_Type = :run_type)
    ORDER BY Batch_ID DESC
    """
    with engine.connect() as conn:
        row = conn.execute(text(sql), {"run_type": run_type}).mappings().first()
        return dict(row) if row else None


def batch_audits(engine, started_at, ended_at) -> List[Dict]:
    sql = """
    SELECT
        Process_Name,
        Source_File_Name,
        Records_Processed,
        Records_Rejected,
        Execution_Status,
        Start_Time,
        End_Time,
        Error_Message
    FROM dbo.Audit_Process_Log
    WHERE Start_Time >= DATEADD(minute, -2, :started_at)
      AND Start_Time <= DATEADD(minute, 2, COALESCE(:ended_at, SYSDATETIME()))
    ORDER BY Log_ID ASC
    """
    with engine.connect() as conn:
        rows = conn.execute(text(sql), {"started_at": started_at, "ended_at": ended_at}).mappings().all()
        return [dict(r) for r in rows]


def target_counts(engine) -> List[Dict]:
    sql = """
    SELECT 'Risk_Assessment_Profiles' AS TableName, COUNT(1) AS Cnt FROM dbo.Risk_Assessment_Profiles
    UNION ALL SELECT 'Customer_Master', COUNT(1) FROM dbo.Customer_Master
    UNION ALL SELECT 'Policy_Ledger', COUNT(1) FROM dbo.Policy_Ledger
    UNION ALL SELECT 'Claim_Register', COUNT(1) FROM dbo.Claim_Register
    """
    with engine.connect() as conn:
        rows = conn.execute(text(sql)).mappings().all()
        return [dict(r) for r in rows]


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify post ETL run status from DB and log files.")
    parser.add_argument("--run-type", choices=["FULL", "INCREMENTAL"], default=None)
    parser.add_argument("--tail-lines", type=int, default=20)
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[1]
    out_log = repo_root / "etl_run_out.log"
    err_log = repo_root / "etl_run_err.log"

    engine = build_engine()
    batch = latest_batch(engine, args.run_type)

    if not batch:
        print(json.dumps({"status": "FAILED", "message": "No matching batch found."}, indent=2, default=str))
        return 1

    audits = batch_audits(engine, batch["Started_At"], batch["Ended_At"])
    counts = target_counts(engine)

    summary = {
        "status": "PASSED" if batch["Status"] == "SUCCESS" else "ATTENTION",
        "batch": batch,
        "audit_rows": audits,
        "target_counts": counts,
        "log_files": {
            "etl_run_out": {
                "path": str(out_log),
                "exists": out_log.exists(),
                "size_bytes": out_log.stat().st_size if out_log.exists() else 0,
                "tail": tail_lines(out_log, args.tail_lines),
            },
            "etl_run_err": {
                "path": str(err_log),
                "exists": err_log.exists(),
                "size_bytes": err_log.stat().st_size if err_log.exists() else 0,
                "tail": tail_lines(err_log, args.tail_lines),
            },
        },
    }

    print(json.dumps(summary, indent=2, default=str))
    return 0 if summary["status"] == "PASSED" else 2


if __name__ == "__main__":
    raise SystemExit(main())
