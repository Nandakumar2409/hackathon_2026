from __future__ import annotations

import os
from datetime import datetime
from typing import Optional
from urllib.parse import quote_plus

import sqlalchemy
from sqlalchemy.engine import Engine

DEFAULT_MSSQL_CONN = (
    "DRIVER={ODBC Driver 17 for SQL Server};"
    "SERVER=logic-server-681700.database.windows.net;"
    "DATABASE=insurance-db;"
    "UID=kamaleshwaran_kandhasamy;"
    "PWD=Curdrice@681700;"
    "Encrypt=yes;"
    "TrustServerCertificate=yes;"
)


def get_connection_string(env_var: str = "MSSQL_ODBC_CONN", default_conn: str = DEFAULT_MSSQL_CONN) -> str:
    return os.getenv(env_var, default_conn)


def build_engine(conn_str: Optional[str] = None) -> Engine:
    final_conn_str = conn_str or get_connection_string()
    return sqlalchemy.create_engine(
        f"mssql+pyodbc:///?odbc_connect={quote_plus(final_conn_str)}",
        future=True,
        pool_pre_ping=True,
    )


def exec_scalar(engine: Engine, sql: str, params: Optional[dict] = None):
    with engine.begin() as conn:
        return conn.execute(sqlalchemy.text(sql), params or {}).scalar_one()


def start_batch(engine: Engine, batch_name: str, run_type: str) -> int:
    sql = """
    INSERT INTO etl.Batch_Run (Batch_Name, Run_Type, Status)
    OUTPUT INSERTED.Batch_ID
    VALUES (:batch_name, :run_type, 'STARTED')
    """
    return int(exec_scalar(engine, sql, {"batch_name": batch_name, "run_type": run_type}))


def close_batch(engine: Engine, batch_id: int, status: str, error_message: Optional[str] = None) -> None:
    with engine.begin() as conn:
        conn.execute(
            sqlalchemy.text(
                """
                UPDATE etl.Batch_Run
                SET Status = :status,
                    Ended_At = SYSUTCDATETIME(),
                    Error_Message = :error_message
                WHERE Batch_ID = :batch_id
                """
            ),
            {"status": status, "error_message": error_message, "batch_id": batch_id},
        )


def start_file_run(engine: Engine, batch_id: int, source_file: str, source_table: str, rows_in_file: int) -> int:
    sql = """
    INSERT INTO etl.File_Run (Batch_ID, Source_File_Name, Source_Table_Name, Records_In_File, Status)
    OUTPUT INSERTED.File_Run_ID
    VALUES (:batch_id, :source_file, :source_table, :rows_in_file, 'STARTED')
    """
    return int(
        exec_scalar(
            engine,
            sql,
            {
                "batch_id": batch_id,
                "source_file": source_file,
                "source_table": source_table,
                "rows_in_file": int(rows_in_file),
            },
        )
    )


def finish_file_run(
    engine: Engine,
    file_run_id: int,
    status: str,
    staged: int,
    valid: int,
    rejected: int,
    error_message: Optional[str] = None,
) -> None:
    with engine.begin() as conn:
        conn.execute(
            sqlalchemy.text(
                """
                UPDATE etl.File_Run
                SET Status = :status,
                    Records_Staged = :staged,
                    Records_Valid = :valid,
                    Records_Rejected = :rejected,
                    Ended_At = SYSUTCDATETIME(),
                    Error_Message = :error_message
                WHERE File_Run_ID = :file_run_id
                """
            ),
            {
                "status": status,
                "staged": int(staged),
                "valid": int(valid),
                "rejected": int(rejected),
                "error_message": error_message,
                "file_run_id": file_run_id,
            },
        )


def log_audit(
    engine: Engine,
    process_name: str,
    source_file: str,
    processed: int,
    rejected: int,
    status: str,
    start_time: datetime,
    error_message: Optional[str],
) -> None:
    stmt = sqlalchemy.text(
        """
        INSERT INTO dbo.Audit_Process_Log
        (
            Process_Name, Source_File_Name, Records_Processed, Records_Rejected,
            Execution_Status, Start_Time, End_Time, Error_Message
        )
        VALUES
        (
            :process_name, :source_file, :processed, :rejected,
            :status, :start_time, SYSUTCDATETIME(), :error_message
        )
        """
    )
    payload = {
        "process_name": process_name,
        "source_file": source_file,
        "processed": int(processed),
        "rejected": int(rejected),
        "status": status,
        "start_time": start_time,
        "error_message": error_message,
    }
    with engine.begin() as conn:
        conn.execute(stmt, payload)
