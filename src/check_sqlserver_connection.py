import argparse
import json
import os
import sys
import time
from urllib.parse import quote_plus

from sqlalchemy import create_engine, text
from sqlalchemy.exc import SQLAlchemyError


def build_engine(conn_str: str):
    return create_engine(
        f"mssql+pyodbc:///?odbc_connect={quote_plus(conn_str)}",
        future=True,
        pool_pre_ping=True,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Check SQL Server connection and basic readiness.")
    parser.add_argument("--server", default="logic-server-681700.database.windows.net", help="Expected server name fragment.")
    parser.add_argument("--database", default="insurance-db", help="Expected database name.")
    parser.add_argument("--timeout", type=int, default=10, help="Connection timeout in seconds.")
    parser.add_argument(
        "--check-write",
        action="store_true",
        help="Also verify write permission using a temp table in a transaction.",
    )
    args = parser.parse_args()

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

    if "Connection Timeout=" not in conn_str and "Connect Timeout=" not in conn_str:
        conn_str = conn_str.rstrip(";") + f";Connection Timeout={args.timeout};"

    result = {
        "status": "FAILED",
        "expected_server": args.server,
        "expected_database": args.database,
        "actual_server": None,
        "actual_database": None,
        "login_name": None,
        "latency_ms": None,
        "write_check": None,
        "message": None,
    }

    start = time.perf_counter()
    try:
        engine = build_engine(conn_str)
        with engine.connect() as conn:
            row = conn.execute(
                text(
                    """
                    SELECT
                        CAST(@@SERVERNAME AS NVARCHAR(256)) AS server_name,
                        CAST(DB_NAME() AS NVARCHAR(256)) AS database_name,
                        CAST(SUSER_SNAME() AS NVARCHAR(256)) AS login_name
                    """
                )
            ).mappings().one()

            result["actual_server"] = row["server_name"]
            result["actual_database"] = row["database_name"]
            result["login_name"] = row["login_name"]

            if args.check_write:
                try:
                    with engine.begin() as wconn:
                        wconn.execute(text("CREATE TABLE #conn_test(id INT NOT NULL);"))
                        wconn.execute(text("INSERT INTO #conn_test(id) VALUES (1);"))
                        wconn.execute(text("SELECT COUNT(1) FROM #conn_test;"))
                    result["write_check"] = "PASSED"
                except Exception:
                    result["write_check"] = "FAILED"
                    raise

        elapsed_ms = round((time.perf_counter() - start) * 1000, 2)
        result["latency_ms"] = elapsed_ms

        expected_server = (args.server or "").lower()
        actual_server = (result["actual_server"] or "").lower()

        # Azure SQL often returns a short host name from @@SERVERNAME.
        expected_server_base = expected_server.split(",")[0].split(".")[0]
        actual_server_base = actual_server.split(",")[0].split(".")[0]

        server_ok = (
            expected_server in actual_server
            or actual_server in expected_server
            or expected_server_base == actual_server_base
        )
        db_ok = (result["actual_database"] or "").lower() == args.database.lower()

        if server_ok and db_ok and (result["write_check"] in (None, "PASSED")):
            result["status"] = "PASSED"
            result["message"] = "Connection established and expectations matched."
            print(json.dumps(result, indent=2))
            return 0

        result["message"] = "Connected, but expected server or database did not match."
        print(json.dumps(result, indent=2))
        return 2

    except SQLAlchemyError as ex:
        result["message"] = f"SQLAlchemy/ODBC error: {str(ex)}"
        print(json.dumps(result, indent=2))
        return 1
    except Exception as ex:
        result["message"] = f"Unexpected error: {str(ex)}"
        print(json.dumps(result, indent=2))
        return 1


if __name__ == "__main__":
    sys.exit(main())
