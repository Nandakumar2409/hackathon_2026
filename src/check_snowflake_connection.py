import argparse
import json
import os
import sys
from typing import Dict, Optional

from snowflake.snowpark import Session


# Local fallback for quick manual testing. Keep this None in shared code.
HARD_CODED_PASSWORD: Optional[str] = None  # "YourHardCodedPasswordHere"


def build_connection_params(args: argparse.Namespace) -> Dict[str, str]:
    password: str = args.password or os.getenv("SNOWFLAKE_PASSWORD") or HARD_CODED_PASSWORD
    if not password:
        raise ValueError(
            "Snowflake password is required. Use --password, set SNOWFLAKE_PASSWORD, or set HARD_CODED_PASSWORD in the script."
        )

    return {
        "account": args.account,
        "user": args.user,
        "password": password,
        "role": args.role,
        "warehouse": args.warehouse,
        "database": args.database,
        "schema": args.schema,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Establish and validate Snowflake connection using Snowpark.")
    parser.add_argument("--account", default="FKUMFVH-JA80332")
    parser.add_argument("--user", default="KAMALESH_EPAM")
    parser.add_argument("--password", help="Snowflake password. Prefer SNOWFLAKE_PASSWORD env var.")
    parser.add_argument("--role", default="TEAM_LOGIC_DETEC")
    parser.add_argument("--warehouse", default="COMPUTE_WH")
    parser.add_argument("--database", default="ANALYTICS_DB")
    parser.add_argument("--schema", default="PUBLIC")
    args = parser.parse_args()

    session: Optional[Session] = None
    result = {
        "status": "FAILED",
        "message": None,
        "connection": {
            "account": args.account,
            "user": args.user,
            "role": args.role,
            "warehouse": args.warehouse,
            "database": args.database,
            "schema": args.schema,
        },
        "validation": None,
    }

    try:
        connection_parameters = build_connection_params(args)
        session = Session.builder.configs(connection_parameters).create()

        row = session.sql(
            """
            SELECT
                CURRENT_ACCOUNT() AS ACCOUNT,
                CURRENT_ROLE() AS ROLE,
                CURRENT_WAREHOUSE() AS WAREHOUSE,
                CURRENT_DATABASE() AS DATABASE_NAME,
                CURRENT_SCHEMA() AS SCHEMA_NAME
            """
        ).collect()[0]

        result["status"] = "PASSED"
        result["message"] = "Snowflake connection established and validated."
        result["validation"] = {
            "account": row["ACCOUNT"],
            "role": row["ROLE"],
            "warehouse": row["WAREHOUSE"],
            "database": row["DATABASE_NAME"],
            "schema": row["SCHEMA_NAME"],
        }
        print(json.dumps(result, indent=2))
        return 0

    except Exception as ex:
        result["message"] = str(ex)
        print(json.dumps(result, indent=2))
        return 1

    finally:
        if session is not None:
            try:
                session.close()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
