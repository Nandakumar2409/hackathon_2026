from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests
try:
    import snowflake.connector
except ImportError:
    snowflake = None
else:
    snowflake = snowflake
import streamlit as st


APP_DIR = Path(__file__).parent
SYSTEM_PROMPT_PATH = APP_DIR / "skill.md"
SCHEMA_DISCOVERY_PROMPT_PATH = APP_DIR / "schema_discovery_skill.md"
AUDIT_DIR = APP_DIR / ".audit"
API_URL = "https://api.anthropic.com/v1/messages"
MAX_ROWS = 200
MAX_TOOL_ROUNDS = 8
BLOCKED_SQL = re.compile(
    r"\b(ALTER|CALL|COPY|CREATE|DELETE|DROP|GET|GRANT|INSERT|MERGE|PUT|REMOVE|REVOKE|TRUNCATE|UPDATE|USE)\b",
    re.IGNORECASE,
)

SNOWFLAKE_TOOL = {
    "name": "run_snowflake_query",
    "description": (
        "Execute one read-only Snowflake SQL statement for metadata discovery or "
        "data-quality validation. Results are capped at 200 rows."
    ),
    "input_schema": {
        "type": "object",
        "properties": {"sql": {"type": "string", "description": "One read-only Snowflake SQL statement."}},
        "required": ["sql"],
        "additionalProperties": False,
    },
}


def setting(name: str, default: str = "") -> str:
    """Read server-side configuration from Streamlit secrets or environment variables."""
    try:
        value = st.secrets.get(name, os.getenv(name, default))
    except FileNotFoundError:
        value = os.getenv(name, default)
    return str(value).strip()


def system_prompt() -> str:
    return "\n\n---\n\n".join(
        (SYSTEM_PROMPT_PATH.read_text(encoding="utf-8"), SCHEMA_DISCOVERY_PROMPT_PATH.read_text(encoding="utf-8"))
    )


def configured() -> tuple[bool, list[str]]:
    required = (
        "ANTHROPIC_API_KEY", "SNOWFLAKE_ACCOUNT", "SNOWFLAKE_USER", "SNOWFLAKE_PASSWORD", "SNOWFLAKE_WAREHOUSE",
    )
    missing = [name for name in required if not setting(name)]
    return not missing, missing


def connection_parameters() -> dict[str, Any]:
    values = {
        "account": setting("SNOWFLAKE_ACCOUNT"),
        "user": setting("SNOWFLAKE_USER"),
        "password": setting("SNOWFLAKE_PASSWORD"),
        "warehouse": setting("SNOWFLAKE_WAREHOUSE"),
        "role": setting("SNOWFLAKE_ROLE"),
        "database": setting("SNOWFLAKE_DATABASE"),
        "schema": setting("SNOWFLAKE_SCHEMA"),
        "client_session_keep_alive": False,
        "session_parameters": {
            "QUERY_TAG": "snowflake-data-quality-copilot",
            "STATEMENT_TIMEOUT_IN_SECONDS": 60,
        },
    }
    return {key: value for key, value in values.items() if value not in ("", None)}


def is_read_only_sql(sql: str) -> tuple[bool, str]:
    cleaned = sql.strip()
    if not cleaned:
        return False, "The SQL statement is empty."
    if cleaned.count(";") > 1 or (";" in cleaned and not cleaned.endswith(";")):
        return False, "Only one SQL statement may be executed at a time."
    statement = cleaned.rstrip(";").lstrip()
    if not re.match(r"^(SELECT|SHOW|DESCRIBE|DESC|WITH|EXPLAIN)\b", statement, re.IGNORECASE):
        return False, "Only SELECT, SHOW, DESCRIBE, WITH, and EXPLAIN statements are allowed."
    if BLOCKED_SQL.search(statement):
        return False, "The statement contains a disallowed write or administrative keyword."
    return True, statement


def run_snowflake_query(sql: str) -> dict[str, Any]:
    allowed, value = is_read_only_sql(sql)
    if not allowed:
        return {"ok": False, "error": value}
    if snowflake is None:
        return {"ok": False, "error": "The Snowflake connector package is not installed."}
    try:
        with snowflake.connector.connect(**connection_parameters()) as connection:
            with connection.cursor() as cursor:
                cursor.execute(value)
                columns = [column[0] for column in cursor.description] if cursor.description else []
                rows = cursor.fetchmany(MAX_ROWS) if columns else []
        return {"ok": True, "columns": columns, "rows": [list(row) for row in rows], "row_limit": MAX_ROWS}
    except Exception as error:
        return {"ok": False, "error": str(error), "snowflake_query_id": getattr(error, "sfqid", None)}


def text_blocks(content: list[dict[str, Any]]) -> str:
    return "\n\n".join(block.get("text", "") for block in content if block.get("type") == "text").strip()


def request_claude(messages: list[dict[str, Any]]) -> dict[str, Any]:
    response = requests.post(
        API_URL,
        headers={
            "content-type": "application/json",
            "x-api-key": setting("ANTHROPIC_API_KEY"),
            "anthropic-version": "2023-06-01",
        },
        json={
            "model": setting("ANTHROPIC_MODEL", "claude-sonnet-4-20250514"),
            "max_tokens": 1800,
            "system": system_prompt(),
            "messages": messages,
            "tools": [SNOWFLAKE_TOOL],
        },
        timeout=120,
    )
    response.raise_for_status()
    return response.json()


def ask_claude(history: list[dict[str, str]]) -> tuple[str, list[dict[str, Any]]]:
    messages: list[dict[str, Any]] = [{"role": item["role"], "content": item["content"]} for item in history]
    tool_audit: list[dict[str, Any]] = []
    for _ in range(MAX_TOOL_ROUNDS):
        response = request_claude(messages)
        content = response.get("content", [])
        tool_uses = [block for block in content if block.get("type") == "tool_use"]
        if not tool_uses:
            answer = text_blocks(content)
            return answer or "Claude returned no displayable text.", tool_audit

        messages.append({"role": "assistant", "content": content})
        tool_results: list[dict[str, Any]] = []
        for tool_use in tool_uses:
            result = run_snowflake_query(tool_use.get("input", {}).get("sql", ""))
            tool_audit.append({"tool": tool_use["name"], "input": tool_use.get("input", {}), "result": result})
            tool_results.append({
                "type": "tool_result",
                "tool_use_id": tool_use["id"],
                "content": json.dumps(result, default=str),
            })
        messages.append({"role": "user", "content": tool_results})
    return "The request exceeded the maximum number of database-query steps.", tool_audit


def reset_chat() -> None:
    st.session_state.messages = []
    st.session_state.audit_log = []


def persist_audit(entry: dict[str, Any]) -> None:
    AUDIT_DIR.mkdir(exist_ok=True)
    with (AUDIT_DIR / "requests.jsonl").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, default=str) + "\n")


st.set_page_config(page_title="Snowflake Data Quality", page_icon="Snowflake", layout="wide")
st.session_state.setdefault("messages", [])
st.session_state.setdefault("audit_log", [])
ready, missing_settings = configured()

with st.sidebar:
    st.title("Snowflake DQ")
    st.caption("Claude + direct Snowflake connection")
    st.divider()
    if ready:
        st.success("Server-side connection configured")
    else:
        st.warning("Configuration required")
        st.code("\n".join(missing_settings), language=None)
        st.caption("Copy `.streamlit/secrets.toml.example` to `secrets.toml`; do not enter credentials in the browser.")
    st.divider()
    st.caption("Use a dedicated, read-only Snowflake role. Completed request audits are written server-side to `.audit/requests.jsonl`.")
    if st.button("Clear conversation", use_container_width=True):
        reset_chat()
        st.rerun()

st.title("Data Quality Copilot")
st.caption("Claude discovers Snowflake metadata through a read-only server-side query tool before validating data.")
if not ready:
    st.info("Add the server-side Anthropic and Snowflake secrets to enable the chat.")

for message in st.session_state.messages:
    with st.chat_message(message["role"]):
        st.markdown(message["content"])

prompt = st.chat_input("Example: Are there duplicate active customer records by email?")
if prompt:
    if not ready:
        st.error("The application is not configured yet. Add the server-side secrets first.")
        st.stop()
    st.session_state.messages.append({"role": "user", "content": prompt})
    with st.chat_message("user"):
        st.markdown(prompt)
    with st.chat_message("assistant"):
        with st.spinner("Discovering metadata and checking the data source…"):
            try:
                answer, tool_audit = ask_claude(st.session_state.messages)
            except requests.HTTPError as error:
                status = error.response.status_code if error.response is not None else "unknown"
                st.error(f"The Anthropic API request failed ({status}).")
                st.stop()
            except requests.RequestException as error:
                st.error(f"Could not reach the Anthropic API: {error}")
                st.stop()
            except OSError as error:
                st.error(f"The prompt or audit files could not be read: {error}")
                st.stop()
        st.markdown(answer)
    st.session_state.messages.append({"role": "assistant", "content": answer})
    audit_entry = {"timestamp": datetime.now(timezone.utc).isoformat(), "question": prompt, "assistant_response": answer, "snowflake_tool_calls": tool_audit}
    st.session_state.audit_log.append(audit_entry)
    try:
        persist_audit(audit_entry)
    except OSError as error:
        st.warning(f"The answer was returned, but its audit record could not be saved: {error}")

if st.session_state.audit_log:
    with st.expander("Audit trail — database activity", expanded=False):
        st.json(st.session_state.audit_log)
