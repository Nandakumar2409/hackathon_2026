"""
pyodbc_connector.py
-------------------
Generic ODBC data-fetcher invoked by Node.js as a child process.

Called with:
    python pyodbc_connector.py <json-args-file>

The JSON args file must contain:
{
  "connection_string": "<ODBC connection string>",
  "table":            "<schema.table or just table>",
  "key_columns":      ["col1", "col2"],   // columns used to identify a record uniquely
  "limit":            100000,             // optional row cap (default 100 000)
  "columns":          ["col1", "col2"],   // optional: only fetch these columns
  "where_column":     "UPDATED_AT",       // optional: watermark column name (for CDC)
  "where_operator":   ">",               // optional: >, >=, =, <, <=  (default >)
  "where_value":      "2026-01-01T00:00:00", // optional: watermark value (ISO string or number)
  "order_by":         "UPDATED_AT ASC"   // optional: ORDER BY clause for incremental ordering
}

Outputs a single JSON object to STDOUT:
{
  "ok":      true,
  "rows":    [ { "col1": "val", ... }, ... ],
  "columns": ["col1", "col2", ...],
  "count":   123,
  "max_watermark": "2026-07-20T12:00:00"   // max value of where_column, if applicable
}

On error:
{
  "ok":    false,
  "error": "message"
}

Node.js reads the STDOUT JSON and processes results in JavaScript.
"""

import sys
import json
import re


def main():
    if len(sys.argv) < 2:
        _fail("Usage: pyodbc_connector.py <json-args-file>")
        return

    args_file = sys.argv[1]
    try:
        with open(args_file, "r", encoding="utf-8") as f:
            args = json.load(f)
    except Exception as e:
        _fail(f"Cannot read args file: {e}")
        return

    connection_string = args.get("connection_string", "")
    table             = args.get("table", "")
    limit             = int(args.get("limit", 100_000))
    columns_filter    = args.get("columns", [])      # optional: only fetch these columns
    where_column      = args.get("where_column", "")  # watermark column for CDC
    where_operator    = args.get("where_operator", ">")  # comparison operator
    where_value       = args.get("where_value", None)    # watermark value
    order_by          = args.get("order_by", "")         # ORDER BY clause

    if not connection_string:
        _fail("connection_string is required")
        return
    if not table:
        _fail("table is required")
        return

    # Validate operator to prevent injection
    allowed_operators = {">", ">=", "=", "<", "<=", "!=", "<>"}
    if where_operator not in allowed_operators:
        _fail(f"Invalid where_operator: {where_operator!r}. Allowed: {allowed_operators}")
        return

    try:
        import pyodbc  # noqa: F401 – checked here so error message is clear
    except ImportError:
        _fail(
            "pyodbc is not installed. Run: pip install pyodbc  "
            "(and ensure the appropriate ODBC driver is installed on this machine)"
        )
        return

    try:
        conn = pyodbc.connect(connection_string, timeout=30)
        cursor = conn.cursor()

        # Build SELECT — use specific columns if requested, else SELECT *
        if columns_filter:
            col_list = ", ".join(f"[{c}]" for c in columns_filter)
        else:
            col_list = "*"

        # Sanitise table name (allow schema.table or [schema].[table])
        safe_table = _sanitize_table(table)

        # Build WHERE clause for watermark / CDC incremental filter
        where_clause = ""
        params       = []
        if where_column and where_value is not None:
            safe_col    = _sanitize_column(where_column)
            where_clause = f"WHERE [{safe_col}] {where_operator} ?"
            params.append(where_value)

        # Build ORDER BY clause
        order_clause = ""
        if order_by:
            order_clause = f"ORDER BY {_sanitize_order_by(order_by)}"

        # Use TOP for SQL Server; works for most pyodbc-connected databases
        sql = (
            f"SELECT TOP {limit} {col_list} "
            f"FROM {safe_table} "
            f"{where_clause} "
            f"{order_clause}"
        ).strip()

        cursor.execute(sql, params)
        column_names = [desc[0] for desc in cursor.description]

        rows = []
        max_watermark = None

        for row in cursor.fetchall():
            record = {}
            for i, col in enumerate(column_names):
                val = row[i]
                # JSON-serialise non-primitive types
                if hasattr(val, "isoformat"):
                    iso = val.isoformat()
                    val = iso
                elif isinstance(val, bytes):
                    val = val.hex()
                record[col] = val

                # Track max watermark value for CDC bookmarking
                if where_column and col.upper() == where_column.upper():
                    if max_watermark is None or str(val) > str(max_watermark):
                        max_watermark = val

            rows.append(record)

        cursor.close()
        conn.close()

        result = {
            "ok":            True,
            "rows":          rows,
            "columns":       column_names,
            "count":         len(rows),
            "max_watermark": max_watermark,
        }
        print(json.dumps(result, ensure_ascii=False, default=str))

    except Exception as e:
        _fail(str(e))


# ── Sanitisation helpers ──────────────────────────────────────────────────────

def _sanitize_table(name: str) -> str:
    """
    Allow:  schema.table  |  [schema].[table]  |  bare_table
    Block:  anything with semicolons, quotes outside brackets, etc.
    """
    n = name.strip()
    # Already bracketed  [schema].[table]  or  [table]
    if re.fullmatch(r"\[[\w\s]+\](\.\[[\w\s]+\])?", n):
        return n
    # schema.table  or  just table  (word chars only)
    if re.fullmatch(r"[\w]+\.[\w]+", n) or re.fullmatch(r"[\w]+", n):
        parts = n.split(".")
        return ".".join(f"[{p}]" for p in parts)
    raise ValueError(f"Unsafe table name: {name!r}")


def _sanitize_column(name: str) -> str:
    """Allow only word characters (letters, digits, underscore) in a column name."""
    n = name.strip().strip("[]")
    if not re.fullmatch(r"[\w]+", n):
        raise ValueError(f"Unsafe column name: {name!r}")
    return n


def _sanitize_order_by(clause: str) -> str:
    """
    Allow ORDER BY expressions of the form:
      col ASC | col DESC | col1 ASC, col2 DESC
    Each token must be a word character or a direction keyword.
    """
    allowed = re.fullmatch(
        r"([\w\[\]]+\s*(ASC|DESC)?)(\s*,\s*[\w\[\]]+\s*(ASC|DESC)?)*",
        clause.strip(),
        re.IGNORECASE,
    )
    if not allowed:
        raise ValueError(f"Unsafe ORDER BY clause: {clause!r}")
    return clause.strip()


def _fail(message: str):
    print(json.dumps({"ok": False, "error": message}), file=sys.stdout)
    sys.exit(1)


if __name__ == "__main__":
    main()
