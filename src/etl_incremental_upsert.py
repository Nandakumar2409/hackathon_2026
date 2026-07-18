import argparse
import json
import os
import re
from datetime import datetime
from typing import Dict, List, Optional, Tuple
from urllib.parse import quote_plus

import pandas as pd
import sqlalchemy
from sqlalchemy.engine import Engine


pd.options.mode.copy_on_write = True


def build_engine() -> Engine:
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
    engine = sqlalchemy.create_engine(
        f"mssql+pyodbc:///?odbc_connect={quote_plus(conn_str)}",
        future=True,
        pool_pre_ping=True,
    )

    @sqlalchemy.event.listens_for(engine, "before_cursor_execute")
    def _fast_exec(conn, cursor, statement, parameters, context, executemany):
        if executemany:
            cursor.fast_executemany = True

    return engine


def exec_scalar(engine: Engine, sql: str, params: Optional[dict] = None):
    with engine.begin() as conn:
        return conn.execute(sqlalchemy.text(sql), params or {}).scalar_one()


def ensure_staging_framework(engine: Engine):
    ddl = """
    IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = 'stg') EXEC('CREATE SCHEMA stg');
    IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = 'etl') EXEC('CREATE SCHEMA etl');

    IF OBJECT_ID('etl.Batch_Run', 'U') IS NULL
    CREATE TABLE etl.Batch_Run
    (
        Batch_ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        Batch_Name VARCHAR(200) NOT NULL,
        Run_Type VARCHAR(30) NOT NULL,
        Status VARCHAR(30) NOT NULL,
        Started_At DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        Ended_At DATETIME2(3) NULL,
        Triggered_By VARCHAR(128) NOT NULL DEFAULT SUSER_SNAME(),
        Error_Message NVARCHAR(MAX) NULL
    );

    IF OBJECT_ID('etl.File_Run', 'U') IS NULL
    CREATE TABLE etl.File_Run
    (
        File_Run_ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        Batch_ID BIGINT NOT NULL,
        Source_File_Name VARCHAR(255) NOT NULL,
        Source_Table_Name VARCHAR(128) NOT NULL,
        Records_In_File INT NULL,
        Records_Staged INT NULL,
        Records_Valid INT NULL,
        Records_Rejected INT NULL,
        Status VARCHAR(30) NOT NULL DEFAULT 'STARTED',
        Started_At DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        Ended_At DATETIME2(3) NULL,
        Error_Message NVARCHAR(MAX) NULL
    );

    IF OBJECT_ID('etl.Row_Rejection', 'U') IS NULL
    CREATE TABLE etl.Row_Rejection
    (
        Rejection_ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        Batch_ID BIGINT NOT NULL,
        Source_Table_Name VARCHAR(128) NOT NULL,
        Business_Key VARCHAR(200) NULL,
        Reject_Code VARCHAR(80) NOT NULL,
        Reject_Reason NVARCHAR(2000) NULL,
        Raw_Payload_JSON NVARCHAR(MAX) NULL,
        Rejected_At DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()
    );

    IF OBJECT_ID('stg.Risk_Profiles_Work', 'U') IS NULL
    CREATE TABLE stg.Risk_Profiles_Work
    (
        Batch_ID BIGINT NOT NULL,
        Risk_Profile_ID VARCHAR(50) NOT NULL,
        Customer_ID VARCHAR(50) NOT NULL,
        Risk_Tier VARCHAR(50) NOT NULL,
        Underwriting_Score INT NOT NULL,
        Geographic_Risk_Zone VARCHAR(50) NOT NULL,
        Geo_Risk_Score DECIMAL(4,2) NOT NULL,
        Catastrophe_Exposure VARCHAR(50) NOT NULL,
        Prior_Claims_Count INT NOT NULL,
        Prior_Claims_Amt DECIMAL(18,2) NOT NULL,
        Years_Driving_Exp INT NULL,
        Mvr_Violations INT NOT NULL,
        Dui_Flag CHAR(1) NOT NULL,
        Property_Age_Years INT NULL,
        Construction_Type VARCHAR(50) NOT NULL,
        Protection_Class INT NOT NULL,
        Territory_Code VARCHAR(50) NOT NULL,
        Profile_Effective_Date DATE NOT NULL,
        Profile_Expiration_Date DATE NOT NULL,
        Last_Review_Date DATE NOT NULL,
        Reviewer_ID VARCHAR(50) NOT NULL,
        Risk_Attributes_JSON NVARCHAR(MAX) NOT NULL,
        Inspection_Results_JSON NVARCHAR(MAX) NOT NULL
    );

    IF OBJECT_ID('stg.Customers_Work', 'U') IS NULL
    CREATE TABLE stg.Customers_Work
    (
        Batch_ID BIGINT NOT NULL,
        Customer_ID VARCHAR(50) NOT NULL,
        First_Name VARCHAR(100) NOT NULL,
        Last_Name VARCHAR(100) NOT NULL,
        Date_Of_Birth DATE NOT NULL,
        Gender CHAR(1) NOT NULL,
        Email VARCHAR(255) NOT NULL,
        Phone_Primary VARCHAR(30) NOT NULL,
        Phone_Secondary VARCHAR(30) NULL,
        Mailing_Street VARCHAR(255) NOT NULL,
        Mailing_City VARCHAR(100) NOT NULL,
        Mailing_State VARCHAR(50) NOT NULL,
        Mailing_Zip VARCHAR(20) NOT NULL,
        Mailing_Country VARCHAR(100) NOT NULL,
        Residence_Street VARCHAR(255) NOT NULL,
        Residence_City VARCHAR(100) NOT NULL,
        Residence_State VARCHAR(50) NOT NULL,
        Residence_Zip VARCHAR(20) NOT NULL,
        Residence_Country VARCHAR(100) NOT NULL,
        Customer_Segment VARCHAR(50) NOT NULL,
        Occupation_Code VARCHAR(30) NOT NULL,
        Annual_Income_Band VARCHAR(50) NOT NULL,
        Credit_Score_Range VARCHAR(50) NOT NULL,
        Account_Status VARCHAR(50) NOT NULL,
        Risk_Profile_ID VARCHAR(50) NOT NULL,
        Demographics_JSON NVARCHAR(MAX) NOT NULL,
        Communication_Prefs_JSON NVARCHAR(MAX) NOT NULL
    );

    IF OBJECT_ID('stg.Policies_Work', 'U') IS NULL
    CREATE TABLE stg.Policies_Work
    (
        Batch_ID BIGINT NOT NULL,
        Policy_ID VARCHAR(50) NOT NULL,
        Customer_ID VARCHAR(50) NOT NULL,
        Policy_Number VARCHAR(100) NOT NULL,
        Line_Of_Business VARCHAR(50) NOT NULL,
        Product_Code VARCHAR(50) NOT NULL,
        Product_Name VARCHAR(100) NOT NULL,
        Policy_Status VARCHAR(50) NOT NULL,
        Lifecycle_Event VARCHAR(50) NOT NULL,
        Effective_Date DATE NOT NULL,
        Expiration_Date DATE NOT NULL,
        Issue_Date DATE NOT NULL,
        Cancellation_Date DATE NULL,
        Cancellation_Reason VARCHAR(100) NULL,
        Term_Months INT NOT NULL,
        Gross_Written_Prem DECIMAL(18,2) NOT NULL,
        Net_Premium DECIMAL(18,2) NOT NULL,
        Policy_Tax DECIMAL(18,2) NOT NULL,
        Commission_Amt DECIMAL(18,2) NOT NULL,
        Commission_Pct DECIMAL(5,2) NOT NULL,
        Agent_Broker_ID VARCHAR(50) NOT NULL,
        Underwriter_ID VARCHAR(50) NOT NULL,
        Payment_Plan VARCHAR(50) NOT NULL,
        Billing_Method VARCHAR(50) NOT NULL,
        Renewal_Count INT NOT NULL,
        Coverage_Details_JSON NVARCHAR(MAX) NOT NULL,
        Endorsements_Hist_JSON NVARCHAR(MAX) NOT NULL
    );

    IF OBJECT_ID('stg.Claims_Work', 'U') IS NULL
    CREATE TABLE stg.Claims_Work
    (
        Batch_ID BIGINT NOT NULL,
        Claim_ID VARCHAR(50) NOT NULL,
        Policy_ID VARCHAR(50) NOT NULL,
        Customer_ID VARCHAR(50) NOT NULL,
        Claim_Number VARCHAR(100) NOT NULL,
        Date_Of_Loss DATE NOT NULL,
        Date_Reported DATE NOT NULL,
        Date_Closed DATE NULL,
        Claim_Status VARCHAR(50) NOT NULL,
        Loss_Type VARCHAR(50) NOT NULL,
        Cause_Of_Loss VARCHAR(MAX) NOT NULL,
        Loss_Street VARCHAR(255) NOT NULL,
        Loss_City VARCHAR(100) NOT NULL,
        Loss_State VARCHAR(50) NOT NULL,
        Loss_Zip VARCHAR(20) NOT NULL,
        Loss_Latitude DECIMAL(9,6) NULL,
        Loss_Longitude DECIMAL(9,6) NULL,
        Claimant_Name VARCHAR(150) NOT NULL,
        Claimant_Type VARCHAR(50) NOT NULL,
        Paid_Loss_Amt DECIMAL(18,2) NOT NULL,
        Paid_Expense_Amt DECIMAL(18,2) NOT NULL,
        Outstanding_Reserve DECIMAL(18,2) NOT NULL,
        Total_Incurred DECIMAL(18,2) NOT NULL,
        Deductible_Applied DECIMAL(18,2) NOT NULL,
        Subrogation_Amt DECIMAL(18,2) NOT NULL,
        Adjuster_ID VARCHAR(50) NOT NULL,
        Litigation_Flag CHAR(1) NOT NULL,
        Fault_Percentage INT NOT NULL,
        Coverage_Code_Applied VARCHAR(50) NOT NULL,
        Siu_Referral_Flag CHAR(1) NOT NULL,
        Claim_Payments_JSON NVARCHAR(MAX) NOT NULL,
        Vehicle_Property_JSON NVARCHAR(MAX) NOT NULL
    );
    """
    with engine.begin() as conn:
        conn.exec_driver_sql(ddl)


def start_batch(engine: Engine, batch_name: str, run_type: str) -> int:
    sql = """
    INSERT INTO etl.Batch_Run (Batch_Name, Run_Type, Status)
    OUTPUT INSERTED.Batch_ID
    VALUES (:batch_name, :run_type, 'STARTED')
    """
    return int(exec_scalar(engine, sql, {"batch_name": batch_name, "run_type": run_type}))


def close_batch(engine: Engine, batch_id: int, status: str, error_message: Optional[str] = None):
    with engine.begin() as conn:
        conn.execute(
            sqlalchemy.text(
                """
                UPDATE etl.Batch_Run
                SET Status = :status, Ended_At = SYSUTCDATETIME(), Error_Message = :error_message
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
                "rows_in_file": rows_in_file,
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
):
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


def log_rejections(engine: Engine, batch_id: int, source_table: str, rejected_df: pd.DataFrame, key_col: str):
    if rejected_df.empty:
        return
    payload = pd.DataFrame(
        {
            "Batch_ID": batch_id,
            "Source_Table_Name": source_table,
            "Business_Key": rejected_df[key_col].astype(str).where(rejected_df[key_col].notna(), None),
            "Reject_Code": rejected_df["Reject_Code"].astype(str),
            "Reject_Reason": rejected_df["Reject_Reason"].astype(str),
            "Raw_Payload_JSON": rejected_df["Raw_Payload_JSON"].astype(str),
        }
    )
    cols = payload.columns.tolist()
    stmt = sqlalchemy.text(
        f"INSERT INTO etl.Row_Rejection ({','.join(f'[{c}]' for c in cols)}) VALUES ({','.join(f':{c}' for c in cols)})"
    )
    with engine.begin() as conn:
        for start in range(0, len(payload), 5000):
            records = payload.iloc[start : start + 5000].to_dict("records")
            conn.execute(stmt, records)


def _to_python_scalar(value):
    if pd.isna(value):
        return None
    if hasattr(value, "item"):
        try:
            return value.item()
        except Exception:
            return value
    return value


def clear_stage_batch(engine: Engine, stage_table: str, batch_id: int):
    with engine.begin() as conn:
        conn.execute(sqlalchemy.text(f"DELETE FROM stg.[{stage_table}] WHERE Batch_ID = :batch_id"), {"batch_id": batch_id})


def stage_valid_rows(engine: Engine, stage_table: str, batch_id: int, df: pd.DataFrame):
    if df.empty:
        return
    staged_df = df.copy()
    staged_df.insert(0, "Batch_ID", batch_id)
    cols = staged_df.columns.tolist()
    stmt = sqlalchemy.text(
        f"INSERT INTO stg.[{stage_table}] ({','.join(f'[{c}]' for c in cols)}) VALUES ({','.join(f':{c}' for c in cols)})"
    )
    with engine.begin() as conn:
        for start in range(0, len(staged_df), 5000):
            chunk = staged_df.iloc[start : start + 5000]
            records = [{k: _to_python_scalar(v) for k, v in row.items()} for row in chunk.to_dict("records")]
            conn.execute(stmt, records)


def run_merge(engine: Engine, batch_id: int, stage_table: str, target_table: str, key_col: str, columns: List[str]):
    non_key_cols = [c for c in columns if c != key_col]
    update_set = ",".join(f"t.[{c}] = s.[{c}]" for c in non_key_cols)
    diff_predicate = " OR ".join(
        f"ISNULL(CONVERT(NVARCHAR(MAX), t.[{c}]), '') <> ISNULL(CONVERT(NVARCHAR(MAX), s.[{c}]), '')"
        for c in non_key_cols
    )
    insert_cols = ",".join(f"[{c}]" for c in columns)
    insert_vals = ",".join(f"s.[{c}]" for c in columns)

    merge_sql = f"""
    MERGE dbo.[{target_table}] AS t
    USING (
        SELECT {','.join(f'[{c}]' for c in columns)}
        FROM stg.[{stage_table}]
        WHERE Batch_ID = :batch_id
    ) AS s
    ON t.[{key_col}] = s.[{key_col}]
    WHEN MATCHED AND ({diff_predicate}) THEN
        UPDATE SET {update_set}, t.[Modified_Date] = SYSDATETIME()
    WHEN NOT MATCHED BY TARGET THEN
        INSERT ({insert_cols}) VALUES ({insert_vals});
    """
    with engine.begin() as conn:
        conn.execute(sqlalchemy.text(merge_sql), {"batch_id": batch_id})


def parse_brace_blocks(text_value: str) -> Optional[str]:
    if not isinstance(text_value, str) or "{" not in text_value or "}" not in text_value:
        return None
    blocks = re.findall(r"([A-Za-z0-9_]+)\{([^{}]*)\}", text_value)
    if not blocks:
        return None
    out = {}
    for block_name, payload in blocks:
        attrs = {}
        for token in payload.split("|"):
            if not token.strip() or ":" not in token:
                return None
            k, v = token.split(":", 1)
            attrs[k.strip()] = v.strip()
        out[block_name] = attrs
    return json.dumps(out, separators=(",", ":"))


def parse_inspection(text_value: str) -> Optional[str]:
    if not isinstance(text_value, str) or not text_value.strip():
        return None
    items = []
    for part in text_value.split(";"):
        fields = part.split(":")
        if len(fields) < 4:
            return None
        kv_blob = ":".join(fields[3:])
        attrs = {}
        for kv in kv_blob.split(","):
            if "=" not in kv:
                return None
            k, v = kv.split("=", 1)
            attrs[k.strip()] = v.strip()
        items.append(
            {
                "inspection_id": fields[0].strip(),
                "inspection_date": fields[1].strip(),
                "status": fields[2].strip(),
                "attributes": attrs,
            }
        )
    return json.dumps(items, separators=(",", ":"))


def parse_kv_equals(text_value: str) -> Optional[str]:
    if not isinstance(text_value, str) or not text_value.strip():
        return None
    out = {}
    for token in text_value.split(";"):
        if not token.strip() or "=" not in token:
            return None
        k, v = token.split("=", 1)
        out[k.strip()] = v.strip()
    return json.dumps(out, separators=(",", ":"))


def parse_kv_colon(text_value: str) -> Optional[str]:
    if not isinstance(text_value, str) or not text_value.strip():
        return None
    out = {}
    for token in text_value.split(";"):
        if not token.strip() or ":" not in token:
            return None
        k, v = token.split(":", 1)
        out[k.strip()] = v.strip()
    return json.dumps(out, separators=(",", ":"))


def parse_coverage(text_value: str) -> Optional[str]:
    if not isinstance(text_value, str) or not text_value.strip():
        return None
    records = []
    for token in text_value.split(";"):
        fields = token.split(":")
        if len(fields) != 5:
            return None
        records.append(
            {
                "coverage_code": fields[0].strip(),
                "coverage_type": fields[1].strip(),
                "limits": fields[2].strip(),
                "deductible": fields[3].strip(),
                "included_flag": fields[4].strip(),
            }
        )
    return json.dumps(records, separators=(",", ":"))


def parse_endorsements(text_value: str) -> Optional[str]:
    if not isinstance(text_value, str) or not text_value.strip():
        return json.dumps([], separators=(",", ":"))
    items = []
    for token in text_value.split("|"):
        fields = token.split(":")
        if len(fields) < 4:
            return None
        items.append(
            {
                "event_date": fields[0].strip(),
                "event_type": fields[1].strip(),
                "subject": fields[2].strip(),
                "value": ":".join(fields[3:]).strip(),
            }
        )
    return json.dumps(items, separators=(",", ":"))


def parse_claim_payments(text_value: str) -> Optional[str]:
    if not isinstance(text_value, str) or not text_value.strip():
        return None
    items = []
    for token in text_value.split(";"):
        fields = token.split(":")
        if len(fields) < 6:
            return None
        items.append(
            {
                "payment_id": fields[0].strip(),
                "payment_date": fields[1].strip(),
                "payment_type": fields[2].strip(),
                "amount": fields[3].strip(),
                "method": fields[4].strip(),
                "status": ":".join(fields[5:]).strip(),
            }
        )
    return json.dumps(items, separators=(",", ":"))


def safe_json_series(series: pd.Series, parser) -> Tuple[pd.Series, pd.Series]:
    parsed = series.map(parser)
    valid = parsed.notna()
    return parsed, valid


def log_audit(
    engine: Engine,
    process_name: str,
    source_file: str,
    processed: int,
    rejected: int,
    status: str,
    start_time: datetime,
    error_message: Optional[str],
):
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
            :status, :start_time, SYSDATETIME(), :error_message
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


def read_csv(path: str) -> pd.DataFrame:
    return pd.read_csv(path, dtype=str, keep_default_na=False, na_values=[""], low_memory=False)


def fetch_key_set(engine: Engine, table: str, key_col: str) -> set:
    q = f"SELECT [{key_col}] AS id FROM dbo.[{table}]"
    df = pd.read_sql(q, engine)
    return set(df["id"].astype(str))


def build_rejected_frame(df: pd.DataFrame, valid_mask: pd.Series, key_col: str, reject_code: str, reject_reason: str) -> pd.DataFrame:
    bad = df.loc[~valid_mask].copy()
    if bad.empty:
        return pd.DataFrame(columns=[key_col, "Reject_Code", "Reject_Reason", "Raw_Payload_JSON"])
    bad["Reject_Code"] = reject_code
    bad["Reject_Reason"] = reject_reason
    bad["Raw_Payload_JSON"] = bad.astype(str).apply(lambda r: json.dumps(r.to_dict(), separators=(",", ":")), axis=1)
    return bad[[key_col, "Reject_Code", "Reject_Reason", "Raw_Payload_JSON"]]


def process_risk_profiles(engine: Engine, path: str, valid_customer_ids: set) -> Tuple[pd.DataFrame, pd.DataFrame, int]:
    src = read_csv(path)
    total = len(src)

    df = src.copy()
    df["UNDERWRITING_SCORE"] = pd.to_numeric(df["UNDERWRITING_SCORE"], errors="coerce")
    df["GEO_RISK_SCORE"] = pd.to_numeric(df["GEO_RISK_SCORE"], errors="coerce")
    df["PRIOR_CLAIMS_COUNT"] = pd.to_numeric(df["PRIOR_CLAIMS_COUNT"], errors="coerce")
    df["PRIOR_CLAIMS_AMT"] = pd.to_numeric(df["PRIOR_CLAIMS_AMT"], errors="coerce")
    df["YEARS_DRIVING_EXP"] = pd.to_numeric(df["YEARS_DRIVING_EXP"], errors="coerce")
    df["MVR_VIOLATIONS"] = pd.to_numeric(df["MVR_VIOLATIONS"], errors="coerce")
    df["PROPERTY_AGE_YEARS"] = pd.to_numeric(df["PROPERTY_AGE_YEARS"], errors="coerce")
    df["PROTECTION_CLASS"] = pd.to_numeric(df["PROTECTION_CLASS"], errors="coerce")

    for c in ["EFFECTIVE_DATE", "EXPIRATION_DATE", "LAST_REVIEW_DATE"]:
        df[c] = pd.to_datetime(df[c], errors="coerce").dt.date

    risk_json, risk_ok = safe_json_series(df["RISK_ATTRIBUTES_SER"], parse_brace_blocks)
    insp_json, insp_ok = safe_json_series(df["INSPECTION_RESULTS_SER"], parse_inspection)

    valid = (
        df["RISK_PROFILE_ID"].notna()
        & (~df["RISK_PROFILE_ID"].duplicated(keep="first"))
        & df["CUSTOMER_ID"].isin(valid_customer_ids)
        & df["RISK_TIER"].isin(["PREFERRED", "STANDARD", "SUBSTANDARD", "DECLINED"])
        & df["UNDERWRITING_SCORE"].between(1, 1000)
        & df["GEO_RISK_SCORE"].between(0, 10)
        & (df["PRIOR_CLAIMS_COUNT"] >= 0)
        & (df["PRIOR_CLAIMS_AMT"] >= 0)
        & (df["MVR_VIOLATIONS"] >= 0)
        & df["DUI_FLAG"].isin(["Y", "N"])
        & (df["PROTECTION_CLASS"].between(1, 10))
        & df["TERRITORY_CODE"].str.match(r"^TERR-\d{3}$", na=False)
        & df["REVIEWER_ID"].str.match(r"^UW-\d{2}$", na=False)
        & (df["EXPIRATION_DATE"] > df["EFFECTIVE_DATE"])
        & risk_ok
        & insp_ok
    )

    out = pd.DataFrame(
        {
            "Risk_Profile_ID": df.loc[valid, "RISK_PROFILE_ID"],
            "Customer_ID": df.loc[valid, "CUSTOMER_ID"],
            "Risk_Tier": df.loc[valid, "RISK_TIER"],
            "Underwriting_Score": df.loc[valid, "UNDERWRITING_SCORE"].astype(int),
            "Geographic_Risk_Zone": df.loc[valid, "GEOGRAPHIC_RISK_ZONE"],
            "Geo_Risk_Score": df.loc[valid, "GEO_RISK_SCORE"].round(2),
            "Catastrophe_Exposure": df.loc[valid, "CATASTROPHE_EXPOSURE"],
            "Prior_Claims_Count": df.loc[valid, "PRIOR_CLAIMS_COUNT"].astype(int),
            "Prior_Claims_Amt": df.loc[valid, "PRIOR_CLAIMS_AMT"].round(2),
            "Years_Driving_Exp": df.loc[valid, "YEARS_DRIVING_EXP"],
            "Mvr_Violations": df.loc[valid, "MVR_VIOLATIONS"].astype(int),
            "Dui_Flag": df.loc[valid, "DUI_FLAG"],
            "Property_Age_Years": df.loc[valid, "PROPERTY_AGE_YEARS"],
            "Construction_Type": df.loc[valid, "CONSTRUCTION_TYPE"],
            "Protection_Class": df.loc[valid, "PROTECTION_CLASS"].astype(int),
            "Territory_Code": df.loc[valid, "TERRITORY_CODE"],
            "Profile_Effective_Date": df.loc[valid, "EFFECTIVE_DATE"],
            "Profile_Expiration_Date": df.loc[valid, "EXPIRATION_DATE"],
            "Last_Review_Date": df.loc[valid, "LAST_REVIEW_DATE"],
            "Reviewer_ID": df.loc[valid, "REVIEWER_ID"],
            "Risk_Attributes_JSON": risk_json.loc[valid],
            "Inspection_Results_JSON": insp_json.loc[valid],
        }
    )

    rejected = build_rejected_frame(
        src,
        valid,
        "RISK_PROFILE_ID",
        "ERR_RISK_DQ",
        "Risk profile row failed DQ or FK checks",
    )
    return out, rejected, total


def process_customers(engine: Engine, path: str) -> Tuple[pd.DataFrame, pd.DataFrame, int]:
    src = read_csv(path)
    total = len(src)

    df = src.copy()
    df["DATE_OF_BIRTH"] = pd.to_datetime(df["DATE_OF_BIRTH"], errors="coerce")
    df["CREATED_DATE"] = pd.to_datetime(df["CREATED_DATE"], errors="coerce").dt.date
    ages = ((pd.Timestamp.now() - df["DATE_OF_BIRTH"]).dt.days / 365.25).astype("float64")

    mail = df["MAILING_ADDRESS"].str.split("|", n=4, expand=True)
    resi = df["RESIDENCE_ADDRESS"].str.split("|", n=4, expand=True)
    mail_ok = mail.notna().all(axis=1)
    res_ok = resi.notna().all(axis=1)

    demo_json, demo_ok = safe_json_series(df["DEMOGRAPHICS_KV"], parse_kv_equals)
    comm_json, comm_ok = safe_json_series(df["COMMUNICATION_PREFS"], parse_kv_colon)

    risk_ids = fetch_key_set(engine, "Risk_Assessment_Profiles", "Risk_Profile_ID")

    valid = (
        df["CUSTOMER_ID"].notna()
        & (~df["CUSTOMER_ID"].duplicated(keep="first"))
        & (ages >= 18)
        & df["GENDER"].isin(["M", "F", "O"])
        & df["EMAIL"].str.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", na=False)
        & df["CUSTOMER_SEGMENT"].isin(["INDIVIDUAL", "COMMERCIAL", "HIGH_NET_WORTH"])
        & df["ACCOUNT_STATUS"].isin(["ACTIVE", "SUSPENDED", "CLOSED"])
        & df["RISK_PROFILE_ID"].isin(risk_ids)
        & mail_ok
        & res_ok
        & demo_ok
        & comm_ok
    )

    out = pd.DataFrame(
        {
            "Customer_ID": df.loc[valid, "CUSTOMER_ID"],
            "First_Name": df.loc[valid, "FIRST_NAME"],
            "Last_Name": df.loc[valid, "LAST_NAME"],
            "Date_Of_Birth": df.loc[valid, "DATE_OF_BIRTH"].dt.date,
            "Gender": df.loc[valid, "GENDER"],
            "Email": df.loc[valid, "EMAIL"],
            "Phone_Primary": df.loc[valid, "PHONE_PRIMARY"],
            "Phone_Secondary": df.loc[valid, "PHONE_SECONDARY"],
            "Mailing_Street": mail.loc[valid, 0],
            "Mailing_City": mail.loc[valid, 1],
            "Mailing_State": mail.loc[valid, 2],
            "Mailing_Zip": mail.loc[valid, 3],
            "Mailing_Country": mail.loc[valid, 4],
            "Residence_Street": resi.loc[valid, 0],
            "Residence_City": resi.loc[valid, 1],
            "Residence_State": resi.loc[valid, 2],
            "Residence_Zip": resi.loc[valid, 3],
            "Residence_Country": resi.loc[valid, 4],
            "Customer_Segment": df.loc[valid, "CUSTOMER_SEGMENT"],
            "Occupation_Code": df.loc[valid, "OCCUPATION_CODE"],
            "Annual_Income_Band": df.loc[valid, "ANNUAL_INCOME_BAND"],
            "Credit_Score_Range": df.loc[valid, "CREDIT_SCORE_RANGE"],
            "Account_Status": df.loc[valid, "ACCOUNT_STATUS"],
            "Risk_Profile_ID": df.loc[valid, "RISK_PROFILE_ID"],
            "Demographics_JSON": demo_json.loc[valid],
            "Communication_Prefs_JSON": comm_json.loc[valid],
        }
    )

    rejected = build_rejected_frame(
        src,
        valid,
        "CUSTOMER_ID",
        "ERR_CUSTOMER_DQ",
        "Customer row failed DQ or FK checks",
    )
    return out, rejected, total


def process_policies(engine: Engine, path: str) -> Tuple[pd.DataFrame, pd.DataFrame, int]:
    src = read_csv(path)
    total = len(src)

    df = src.copy()
    for c in ["EFFECTIVE_DATE", "EXPIRATION_DATE", "ISSUE_DATE", "CANCELLATION_DATE"]:
        df[c] = pd.to_datetime(df[c], errors="coerce").dt.date

    for c in [
        "TERM_MONTHS",
        "GROSS_WRITTEN_PREM",
        "NET_PREMIUM",
        "POLICY_TAX",
        "COMMISSION_AMT",
        "COMMISSION_PCT",
        "RENEWAL_COUNT",
    ]:
        df[c] = pd.to_numeric(df[c], errors="coerce")

    cov_json, cov_ok = safe_json_series(df["COVERAGE_DETAILS_SER"], parse_coverage)
    end_json, end_ok = safe_json_series(df["ENDORSEMENTS_HIST"], parse_endorsements)

    customer_ids = fetch_key_set(engine, "Customer_Master", "Customer_ID")

    valid = (
        df["POLICY_ID"].notna()
        & (~df["POLICY_ID"].duplicated(keep="first"))
        & df["CUSTOMER_ID"].isin(customer_ids)
        & df["LINE_OF_BUSINESS"].isin(["AUTO", "HOME", "LIFE", "COMMERCIAL"])
        & df["POLICY_STATUS"].isin(["IN_FORCE", "LAPSED", "CANCELLED", "EXPIRED", "PENDING"])
        & df["LIFECYCLE_EVENT"].isin(["NEW_BUSINESS", "RENEWAL", "ENDORSEMENT", "CANCEL"])
        & df["PAYMENT_PLAN"].isin(["ANNUAL", "SEMI_ANNUAL", "QUARTERLY", "MONTHLY"])
        & df["BILLING_METHOD"].isin(["EFT", "CREDIT_CARD", "INVOICE"])
        & df["TERM_MONTHS"].isin([6, 12])
        & (df["GROSS_WRITTEN_PREM"] >= 0)
        & (df["NET_PREMIUM"] >= 0)
        & (df["POLICY_TAX"] >= 0)
        & (df["COMMISSION_AMT"] >= 0)
        & (df["COMMISSION_PCT"] >= 0)
        & (df["EXPIRATION_DATE"] > df["EFFECTIVE_DATE"])
        & df["AGENT_BROKER_ID"].str.match(r"^BRK-\d{3}$", na=False)
        & df["UNDERWRITER_ID"].str.match(r"^UW-\d{2}$", na=False)
        & cov_ok
        & end_ok
    )

    out = pd.DataFrame(
        {
            "Policy_ID": df.loc[valid, "POLICY_ID"],
            "Customer_ID": df.loc[valid, "CUSTOMER_ID"],
            "Policy_Number": df.loc[valid, "POLICY_NUMBER"],
            "Line_Of_Business": df.loc[valid, "LINE_OF_BUSINESS"],
            "Product_Code": df.loc[valid, "PRODUCT_CODE"],
            "Product_Name": df.loc[valid, "PRODUCT_NAME"],
            "Policy_Status": df.loc[valid, "POLICY_STATUS"],
            "Lifecycle_Event": df.loc[valid, "LIFECYCLE_EVENT"],
            "Effective_Date": df.loc[valid, "EFFECTIVE_DATE"],
            "Expiration_Date": df.loc[valid, "EXPIRATION_DATE"],
            "Issue_Date": df.loc[valid, "ISSUE_DATE"],
            "Cancellation_Date": df.loc[valid, "CANCELLATION_DATE"],
            "Cancellation_Reason": df.loc[valid, "CANCELLATION_REASON"],
            "Term_Months": df.loc[valid, "TERM_MONTHS"].astype(int),
            "Gross_Written_Prem": df.loc[valid, "GROSS_WRITTEN_PREM"].round(2),
            "Net_Premium": df.loc[valid, "NET_PREMIUM"].round(2),
            "Policy_Tax": df.loc[valid, "POLICY_TAX"].round(2),
            "Commission_Amt": df.loc[valid, "COMMISSION_AMT"].round(2),
            "Commission_Pct": df.loc[valid, "COMMISSION_PCT"].round(2),
            "Agent_Broker_ID": df.loc[valid, "AGENT_BROKER_ID"],
            "Underwriter_ID": df.loc[valid, "UNDERWRITER_ID"],
            "Payment_Plan": df.loc[valid, "PAYMENT_PLAN"],
            "Billing_Method": df.loc[valid, "BILLING_METHOD"],
            "Renewal_Count": df.loc[valid, "RENEWAL_COUNT"].astype(int),
            "Coverage_Details_JSON": cov_json.loc[valid],
            "Endorsements_Hist_JSON": end_json.loc[valid],
        }
    )

    rejected = build_rejected_frame(
        src,
        valid,
        "POLICY_ID",
        "ERR_POLICY_DQ",
        "Policy row failed DQ or FK checks",
    )
    return out, rejected, total


def process_claims(engine: Engine, path: str) -> Tuple[pd.DataFrame, pd.DataFrame, int]:
    src = read_csv(path)
    total = len(src)

    df = src.copy()
    for c in ["DATE_OF_LOSS", "DATE_REPORTED", "DATE_CLOSED"]:
        df[c] = pd.to_datetime(df[c], errors="coerce").dt.date

    for c in [
        "PAID_LOSS_AMT",
        "PAID_EXPENSE_AMT",
        "OUTSTANDING_RESERVE",
        "TOTAL_INCURRED",
        "DEDUCTIBLE_APPLIED",
        "SUBROGATION_AMT",
        "FAULT_PERCENTAGE",
    ]:
        df[c] = pd.to_numeric(df[c], errors="coerce")

    location = df["LOSS_LOCATION"].str.split("|", n=5, expand=True)
    loc_ok = location.notna().all(axis=1)

    payments_json, payments_ok = safe_json_series(df["CLAIM_PAYMENTS_SER"], parse_claim_payments)
    vehicle_json, vehicle_ok = safe_json_series(df["VEHICLE_PROPERTY_SER"], parse_kv_equals)

    policy_ids = fetch_key_set(engine, "Policy_Ledger", "Policy_ID")
    customer_ids = fetch_key_set(engine, "Customer_Master", "Customer_ID")

    expected_total = (
        df["PAID_LOSS_AMT"].fillna(0)
        + df["PAID_EXPENSE_AMT"].fillna(0)
        + df["OUTSTANDING_RESERVE"].fillna(0)
    ).round(2)

    valid = (
        df["CLAIM_ID"].notna()
        & (~df["CLAIM_ID"].duplicated(keep="first"))
        & df["POLICY_ID"].isin(policy_ids)
        & df["CUSTOMER_ID"].isin(customer_ids)
        & (df["DATE_REPORTED"] >= df["DATE_OF_LOSS"])
        & df["CLAIM_STATUS"].isin(["OPEN", "CLOSED", "REOPENED", "DENIED", "SUBROGATION"])
        & df["LOSS_TYPE"].isin(["COLLISION", "THEFT", "FIRE", "WATER", "LIABILITY", "OTHER"])
        & df["CLAIMANT_TYPE"].isin(["INSURED", "THIRD_PARTY"])
        & (df["PAID_LOSS_AMT"] >= 0)
        & (df["PAID_EXPENSE_AMT"] >= 0)
        & (df["OUTSTANDING_RESERVE"] >= 0)
        & (df["TOTAL_INCURRED"] >= 0)
        & (df["DEDUCTIBLE_APPLIED"] >= 0)
        & (df["SUBROGATION_AMT"] >= 0)
        & (df["FAULT_PERCENTAGE"].between(0, 100))
        & (df["TOTAL_INCURRED"].round(2) == expected_total)
        & df["ADJUSTER_ID"].str.match(r"^ADJ-\d{3}$", na=False)
        & df["LITIGATION_FLAG"].isin(["Y", "N"])
        & df["SIU_REFERRAL_FLAG"].isin(["Y", "N"])
        & loc_ok
        & payments_ok
        & vehicle_ok
    )

    out = pd.DataFrame(
        {
            "Claim_ID": df.loc[valid, "CLAIM_ID"],
            "Policy_ID": df.loc[valid, "POLICY_ID"],
            "Customer_ID": df.loc[valid, "CUSTOMER_ID"],
            "Claim_Number": df.loc[valid, "CLAIM_NUMBER"],
            "Date_Of_Loss": df.loc[valid, "DATE_OF_LOSS"],
            "Date_Reported": df.loc[valid, "DATE_REPORTED"],
            "Date_Closed": df.loc[valid, "DATE_CLOSED"],
            "Claim_Status": df.loc[valid, "CLAIM_STATUS"],
            "Loss_Type": df.loc[valid, "LOSS_TYPE"],
            "Cause_Of_Loss": df.loc[valid, "CAUSE_OF_LOSS"],
            "Loss_Street": location.loc[valid, 0],
            "Loss_City": location.loc[valid, 1],
            "Loss_State": location.loc[valid, 2],
            "Loss_Zip": location.loc[valid, 3],
            "Loss_Latitude": pd.to_numeric(location.loc[valid, 4], errors="coerce"),
            "Loss_Longitude": pd.to_numeric(location.loc[valid, 5], errors="coerce"),
            "Claimant_Name": df.loc[valid, "CLAIMINANT_NAME"],
            "Claimant_Type": df.loc[valid, "CLAIMANT_TYPE"],
            "Paid_Loss_Amt": df.loc[valid, "PAID_LOSS_AMT"].round(2),
            "Paid_Expense_Amt": df.loc[valid, "PAID_EXPENSE_AMT"].round(2),
            "Outstanding_Reserve": df.loc[valid, "OUTSTANDING_RESERVE"].round(2),
            "Total_Incurred": df.loc[valid, "TOTAL_INCURRED"].round(2),
            "Deductible_Applied": df.loc[valid, "DEDUCTIBLE_APPLIED"].round(2),
            "Subrogation_Amt": df.loc[valid, "SUBROGATION_AMT"].round(2),
            "Adjuster_ID": df.loc[valid, "ADJUSTER_ID"],
            "Litigation_Flag": df.loc[valid, "LITIGATION_FLAG"],
            "Fault_Percentage": df.loc[valid, "FAULT_PERCENTAGE"].astype(int),
            "Coverage_Code_Applied": df.loc[valid, "COVERAGE_CODE_APPLIED"],
            "Siu_Referral_Flag": df.loc[valid, "SIU_REFERRAL_FLAG"],
            "Claim_Payments_JSON": payments_json.loc[valid],
            "Vehicle_Property_JSON": vehicle_json.loc[valid],
        }
    )

    valid_geo = out["Loss_Latitude"].notna() & out["Loss_Longitude"].notna()
    out = out.loc[valid_geo]

    rejected = build_rejected_frame(
        src,
        valid,
        "CLAIM_ID",
        "ERR_CLAIM_DQ",
        "Claim row failed DQ or FK checks",
    )
    return out, rejected, total


def run_pipeline(data_dir: str, run_type: str):
    engine = build_engine()
    ensure_staging_framework(engine)

    files = {
        "risk": os.path.join(data_dir, "Risk_Profiles_Source.csv"),
        "customers": os.path.join(data_dir, "Customers_Source.csv"),
        "policies": os.path.join(data_dir, "Policies_Source.csv"),
        "claims": os.path.join(data_dir, "Claims_Source.csv"),
    }

    batch_id = start_batch(engine, batch_name=f"INSURANCE_ODS_{datetime.now().strftime('%Y%m%d_%H%M%S')}", run_type=run_type)
    tracker: List[Dict[str, str]] = []

    start = datetime.now()
    try:
        source_customers = set(read_csv(files["customers"])["CUSTOMER_ID"].astype(str))
        target_customers = fetch_key_set(engine, "Customer_Master", "Customer_ID")
        valid_customers = source_customers.union(target_customers)
        out, rejected_df, total = process_risk_profiles(engine, files["risk"], valid_customers)
        file_run_id = start_file_run(engine, batch_id, os.path.basename(files["risk"]), "stg.Risk_Profiles_Work", total)
        clear_stage_batch(engine, "Risk_Profiles_Work", batch_id)
        stage_valid_rows(engine, "Risk_Profiles_Work", batch_id, out)
        log_rejections(engine, batch_id, "stg.Risk_Profiles_Work", rejected_df, "RISK_PROFILE_ID")
        run_merge(engine, batch_id, "Risk_Profiles_Work", "Risk_Assessment_Profiles", "Risk_Profile_ID", out.columns.tolist())
        finish_file_run(engine, file_run_id, "SUCCESS", total, len(out), len(rejected_df))
        log_audit(engine, "ETL_RISK_PROFILES", os.path.basename(files["risk"]), len(out), len(rejected_df), "SUCCESS", start, None)
    except Exception as ex:
        tracker.append({"table": "Risk_Assessment_Profiles", "error": str(ex)})
        log_audit(engine, "ETL_RISK_PROFILES", os.path.basename(files["risk"]), 0, 0, "FAILED", start, str(ex))

    start = datetime.now()
    try:
        out, rejected_df, total = process_customers(engine, files["customers"])
        file_run_id = start_file_run(engine, batch_id, os.path.basename(files["customers"]), "stg.Customers_Work", total)
        clear_stage_batch(engine, "Customers_Work", batch_id)
        stage_valid_rows(engine, "Customers_Work", batch_id, out)
        log_rejections(engine, batch_id, "stg.Customers_Work", rejected_df, "CUSTOMER_ID")
        run_merge(engine, batch_id, "Customers_Work", "Customer_Master", "Customer_ID", out.columns.tolist())
        finish_file_run(engine, file_run_id, "SUCCESS", total, len(out), len(rejected_df))
        log_audit(
            engine,
            "ETL_CUSTOMER_MASTER",
            os.path.basename(files["customers"]),
            len(out),
            len(rejected_df),
            "SUCCESS",
            start,
            None,
        )
    except Exception as ex:
        tracker.append({"table": "Customer_Master", "error": str(ex)})
        log_audit(
            engine,
            "ETL_CUSTOMER_MASTER",
            os.path.basename(files["customers"]),
            0,
            0,
            "FAILED",
            start,
            str(ex),
        )

    start = datetime.now()
    try:
        out, rejected_df, total = process_policies(engine, files["policies"])
        file_run_id = start_file_run(engine, batch_id, os.path.basename(files["policies"]), "stg.Policies_Work", total)
        clear_stage_batch(engine, "Policies_Work", batch_id)
        stage_valid_rows(engine, "Policies_Work", batch_id, out)
        log_rejections(engine, batch_id, "stg.Policies_Work", rejected_df, "POLICY_ID")
        run_merge(engine, batch_id, "Policies_Work", "Policy_Ledger", "Policy_ID", out.columns.tolist())
        finish_file_run(engine, file_run_id, "SUCCESS", total, len(out), len(rejected_df))
        log_audit(engine, "ETL_POLICY_LEDGER", os.path.basename(files["policies"]), len(out), len(rejected_df), "SUCCESS", start, None)
    except Exception as ex:
        tracker.append({"table": "Policy_Ledger", "error": str(ex)})
        log_audit(engine, "ETL_POLICY_LEDGER", os.path.basename(files["policies"]), 0, 0, "FAILED", start, str(ex))

    start = datetime.now()
    try:
        out, rejected_df, total = process_claims(engine, files["claims"])
        file_run_id = start_file_run(engine, batch_id, os.path.basename(files["claims"]), "stg.Claims_Work", total)
        clear_stage_batch(engine, "Claims_Work", batch_id)
        stage_valid_rows(engine, "Claims_Work", batch_id, out)
        log_rejections(engine, batch_id, "stg.Claims_Work", rejected_df, "CLAIM_ID")
        run_merge(engine, batch_id, "Claims_Work", "Claim_Register", "Claim_ID", out.columns.tolist())
        finish_file_run(engine, file_run_id, "SUCCESS", total, len(out), len(rejected_df))
        log_audit(engine, "ETL_CLAIM_REGISTER", os.path.basename(files["claims"]), len(out), len(rejected_df), "SUCCESS", start, None)
    except Exception as ex:
        tracker.append({"table": "Claim_Register", "error": str(ex)})
        log_audit(engine, "ETL_CLAIM_REGISTER", os.path.basename(files["claims"]), 0, 0, "FAILED", start, str(ex))

    if tracker:
        close_batch(engine, batch_id, "PARTIAL", json.dumps(tracker, separators=(",", ":")))
        print("Errors captured:")
        for item in tracker:
            print(item)
    else:
        close_batch(engine, batch_id, "SUCCESS", None)
        print("ETL completed successfully with resilient table-level execution.")


def main():
    parser = argparse.ArgumentParser(description="Incremental upsert ETL for insurance-db.")
    parser.add_argument("--data-dir", default="data/raw", help="Source CSV directory")
    parser.add_argument("--run-type", default="INCREMENTAL", choices=["FULL", "INCREMENTAL"], help="Batch run type")
    args = parser.parse_args()
    run_pipeline(args.data_dir, args.run_type)


if __name__ == "__main__":
    main()
