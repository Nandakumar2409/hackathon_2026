from __future__ import annotations

import argparse
import json
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Tuple

import pandas as pd
from sqlalchemy import text
from sqlalchemy.engine import Engine

from common_sql_utils import (
    build_engine,
    close_batch,
    finish_file_run,
    log_audit,
    start_batch,
    start_file_run,
)


REPORT_CONFIG = [
    {
        "name": "Claims Leakage & Fraud Signals",
        "table_name": "dbo.Rpt_Claims_Leakage_Fraud",
        "csv_name": "claims_leakage_fraud_signals.csv",
        "process_name": "REVEXP_RPT_CLAIMS_LEAKAGE",
    },
    {
        "name": "Customer 360 Retention",
        "table_name": "dbo.Rpt_Customer360_Retention",
        "csv_name": "customer360_retention.csv",
        "process_name": "REVEXP_RPT_CUSTOMER360",
    },
    {
        "name": "Underwriting Portfolio Quality",
        "table_name": "dbo.Rpt_Underwriting_Portfolio_Quality",
        "csv_name": "underwriting_portfolio_quality.csv",
        "process_name": "REVEXP_RPT_UNDERWRITING",
    },
]


def safe_log_audit(
    engine: Engine,
    process_name: str,
    source_file: str,
    processed: int,
    rejected: int,
    status: str,
    start_time: datetime,
    error_message: str | None,
) -> None:
    try:
        log_audit(
            engine=engine,
            process_name=process_name,
            source_file=source_file,
            processed=processed,
            rejected=rejected,
            status=status,
            start_time=start_time,
            error_message=error_message,
        )
    except Exception as ex:  # pragma: no cover - best effort telemetry
        print(f"Warning: audit logging failed for {process_name}: {ex}")


def ensure_reporting_tables(engine: Engine) -> None:
    ddl = """
    IF OBJECT_ID('dbo.Rpt_Claims_Leakage_Fraud', 'U') IS NULL
    CREATE TABLE dbo.Rpt_Claims_Leakage_Fraud
    (
        Report_Row_ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        Claim_ID VARCHAR(50) NOT NULL,
        Policy_ID VARCHAR(50) NOT NULL,
        Customer_ID VARCHAR(50) NOT NULL,
        Claim_Number VARCHAR(100) NOT NULL,
        Date_Of_Loss DATE NOT NULL,
        Date_Reported DATE NOT NULL,
        Claim_Status VARCHAR(50) NOT NULL,
        Loss_Type VARCHAR(50) NOT NULL,
        Line_Of_Business VARCHAR(50) NULL,
        Risk_Tier VARCHAR(50) NULL,
        Territory_Code VARCHAR(50) NULL,
        Total_Incurred DECIMAL(18,2) NOT NULL,
        Paid_Loss_Amt DECIMAL(18,2) NOT NULL,
        Outstanding_Reserve DECIMAL(18,2) NOT NULL,
        Fault_Percentage INT NOT NULL,
        Claim_Sequence_Num INT NOT NULL,
        Loss_Type_Severity_Rank INT NOT NULL,
        Next_Claim_Date DATE NULL,
        Days_To_Next_Claim INT NULL,
        High_Severity_Flag CHAR(1) NOT NULL,
        Rapid_Repeat_Flag CHAR(1) NOT NULL,
        Fraud_Risk_Band VARCHAR(20) NOT NULL,
        Load_Batch_ID BIGINT NOT NULL,
        Load_Timestamp DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()
    );

    IF OBJECT_ID('dbo.Rpt_Customer360_Retention', 'U') IS NULL
    CREATE TABLE dbo.Rpt_Customer360_Retention
    (
        Report_Row_ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        Customer_ID VARCHAR(50) NOT NULL,
        Customer_Segment VARCHAR(50) NOT NULL,
        Account_Status VARCHAR(50) NOT NULL,
        Risk_Profile_ID VARCHAR(50) NULL,
        Risk_Tier VARCHAR(50) NULL,
        Territory_Code VARCHAR(50) NULL,
        Total_Policies INT NOT NULL,
        Active_Policies INT NOT NULL,
        Total_Claims INT NOT NULL,
        Open_Claims INT NOT NULL,
        Closed_Claims INT NOT NULL,
        Total_Incurred DECIMAL(18,2) NOT NULL,
        Avg_Claim_Amount DECIMAL(18,2) NOT NULL,
        Last_Claim_Date DATE NULL,
        Days_Since_Last_Claim INT NULL,
        Customer_Tenure_Days INT NULL,
        Segment_Premium_Rank INT NOT NULL,
        Segment_Row_Num INT NOT NULL,
        Next_Customer_Incurred DECIMAL(18,2) NULL,
        Incurred_Gap_To_Next DECIMAL(18,2) NULL,
        Retention_Risk_Flag CHAR(1) NOT NULL,
        Churn_Risk_Band VARCHAR(20) NOT NULL,
        Value_Tier VARCHAR(20) NOT NULL,
        Load_Batch_ID BIGINT NOT NULL,
        Load_Timestamp DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()
    );

    IF OBJECT_ID('dbo.Rpt_Underwriting_Portfolio_Quality', 'U') IS NULL
    CREATE TABLE dbo.Rpt_Underwriting_Portfolio_Quality
    (
        Report_Row_ID BIGINT IDENTITY(1,1) PRIMARY KEY,
        Policy_ID VARCHAR(50) NOT NULL,
        Customer_ID VARCHAR(50) NOT NULL,
        Policy_Number VARCHAR(100) NOT NULL,
        Line_Of_Business VARCHAR(50) NOT NULL,
        Policy_Status VARCHAR(50) NOT NULL,
        Lifecycle_Event VARCHAR(50) NOT NULL,
        Policy_Expiration_Date DATE NOT NULL,
        Risk_Profile_ID VARCHAR(50) NULL,
        Risk_Tier VARCHAR(50) NULL,
        Underwriting_Score INT NULL,
        Territory_Code VARCHAR(50) NULL,
        Net_Premium DECIMAL(18,2) NOT NULL,
        Gross_Written_Prem DECIMAL(18,2) NOT NULL,
        Total_Incurred DECIMAL(18,2) NOT NULL,
        Loss_Ratio DECIMAL(18,6) NOT NULL,
        Renewal_Count INT NOT NULL,
        Lob_Premium_Row_Num INT NOT NULL,
        RiskTier_Loss_Rank INT NOT NULL,
        Next_Policy_Expiration DATE NULL,
        Days_To_Next_Expiry INT NULL,
        Pricing_Adequacy_Flag CHAR(1) NOT NULL,
        Underwriting_Action VARCHAR(30) NOT NULL,
        Portfolio_Quality_Band VARCHAR(20) NOT NULL,
        Load_Batch_ID BIGINT NOT NULL,
        Load_Timestamp DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME()
    );

    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Rpt_Claims_Leakage_Fraud_Claim_ID' AND object_id = OBJECT_ID('dbo.Rpt_Claims_Leakage_Fraud'))
        CREATE INDEX IX_Rpt_Claims_Leakage_Fraud_Claim_ID ON dbo.Rpt_Claims_Leakage_Fraud(Claim_ID);

    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Rpt_Customer360_Retention_Customer_ID' AND object_id = OBJECT_ID('dbo.Rpt_Customer360_Retention'))
        CREATE INDEX IX_Rpt_Customer360_Retention_Customer_ID ON dbo.Rpt_Customer360_Retention(Customer_ID);

    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Rpt_Underwriting_Portfolio_Quality_Policy_ID' AND object_id = OBJECT_ID('dbo.Rpt_Underwriting_Portfolio_Quality'))
        CREATE INDEX IX_Rpt_Underwriting_Portfolio_Quality_Policy_ID ON dbo.Rpt_Underwriting_Portfolio_Quality(Policy_ID);
    """
    with engine.begin() as conn:
        conn.exec_driver_sql(ddl)


def populate_claims_leakage(engine: Engine, batch_id: int, row_limit: int) -> int:
    sql = f"""
    WITH risk_latest AS (
        SELECT
            r.*,
            ROW_NUMBER() OVER (PARTITION BY r.Customer_ID ORDER BY r.Profile_Effective_Date DESC, r.Risk_Profile_ID DESC) AS rn
        FROM dbo.Risk_Assessment_Profiles r
    ),
    base AS (
        SELECT
            c.Claim_ID,
            c.Policy_ID,
            c.Customer_ID,
            c.Claim_Number,
            c.Date_Of_Loss,
            c.Date_Reported,
            c.Claim_Status,
            c.Loss_Type,
            p.Line_Of_Business,
            rl.Risk_Tier,
            rl.Territory_Code,
            c.Total_Incurred,
            c.Paid_Loss_Amt,
            c.Outstanding_Reserve,
            c.Fault_Percentage,
            ROW_NUMBER() OVER (PARTITION BY c.Customer_ID ORDER BY c.Date_Reported, c.Claim_ID) AS Claim_Sequence_Num,
            RANK() OVER (PARTITION BY c.Loss_Type ORDER BY c.Total_Incurred DESC) AS Loss_Type_Severity_Rank,
            LEAD(c.Date_Reported) OVER (PARTITION BY c.Customer_ID ORDER BY c.Date_Reported, c.Claim_ID) AS Next_Claim_Date
        FROM dbo.Claim_Register c
        LEFT JOIN dbo.Policy_Ledger p ON p.Policy_ID = c.Policy_ID
        LEFT JOIN risk_latest rl ON rl.Customer_ID = c.Customer_ID AND rl.rn = 1
    )
    INSERT INTO dbo.Rpt_Claims_Leakage_Fraud
    (
        Claim_ID, Policy_ID, Customer_ID, Claim_Number, Date_Of_Loss, Date_Reported,
        Claim_Status, Loss_Type, Line_Of_Business, Risk_Tier, Territory_Code,
        Total_Incurred, Paid_Loss_Amt, Outstanding_Reserve, Fault_Percentage,
        Claim_Sequence_Num, Loss_Type_Severity_Rank, Next_Claim_Date, Days_To_Next_Claim,
        High_Severity_Flag, Rapid_Repeat_Flag, Fraud_Risk_Band,
        Load_Batch_ID, Load_Timestamp
    )
    SELECT TOP ({int(row_limit)})
        b.Claim_ID,
        b.Policy_ID,
        b.Customer_ID,
        b.Claim_Number,
        b.Date_Of_Loss,
        b.Date_Reported,
        b.Claim_Status,
        b.Loss_Type,
        b.Line_Of_Business,
        b.Risk_Tier,
        b.Territory_Code,
        b.Total_Incurred,
        b.Paid_Loss_Amt,
        b.Outstanding_Reserve,
        b.Fault_Percentage,
        b.Claim_Sequence_Num,
        b.Loss_Type_Severity_Rank,
        b.Next_Claim_Date,
        CASE WHEN b.Next_Claim_Date IS NULL THEN NULL ELSE DATEDIFF(DAY, b.Date_Reported, b.Next_Claim_Date) END AS Days_To_Next_Claim,
        CASE WHEN b.Total_Incurred >= 25000 OR b.Fault_Percentage >= 80 THEN 'Y' ELSE 'N' END AS High_Severity_Flag,
        CASE WHEN b.Next_Claim_Date IS NOT NULL AND DATEDIFF(DAY, b.Date_Reported, b.Next_Claim_Date) <= 45 THEN 'Y' ELSE 'N' END AS Rapid_Repeat_Flag,
        CASE
            WHEN (b.Total_Incurred >= 25000 OR b.Fault_Percentage >= 80)
                 AND b.Next_Claim_Date IS NOT NULL
                 AND DATEDIFF(DAY, b.Date_Reported, b.Next_Claim_Date) <= 45 THEN 'HIGH'
            WHEN (b.Total_Incurred >= 15000 OR b.Fault_Percentage >= 60) THEN 'MEDIUM'
            ELSE 'LOW'
        END AS Fraud_Risk_Band,
        :batch_id,
        SYSUTCDATETIME()
    FROM base b
    ORDER BY b.Loss_Type_Severity_Rank, b.Claim_ID;
    """

    with engine.begin() as conn:
        conn.execute(text("DELETE FROM dbo.Rpt_Claims_Leakage_Fraud"))
        conn.execute(text(sql), {"batch_id": batch_id})

    return int(pd.read_sql("SELECT COUNT(1) AS c FROM dbo.Rpt_Claims_Leakage_Fraud", engine).iloc[0]["c"])


def populate_customer360_retention(engine: Engine, batch_id: int, row_limit: int) -> int:
    sql = f"""
    WITH risk_latest AS (
        SELECT
            r.*,
            ROW_NUMBER() OVER (PARTITION BY r.Customer_ID ORDER BY r.Profile_Effective_Date DESC, r.Risk_Profile_ID DESC) AS rn
        FROM dbo.Risk_Assessment_Profiles r
    ),
    policy_agg AS (
        SELECT
            p.Customer_ID,
            COUNT(1) AS Total_Policies,
            SUM(CASE WHEN p.Policy_Status IN ('IN_FORCE', 'PENDING') THEN 1 ELSE 0 END) AS Active_Policies,
            SUM(p.Net_Premium) AS Total_Net_Premium,
            MIN(p.Issue_Date) AS First_Issue_Date
        FROM dbo.Policy_Ledger p
        GROUP BY p.Customer_ID
    ),
    claim_agg AS (
        SELECT
            c.Customer_ID,
            COUNT(1) AS Total_Claims,
            SUM(CASE WHEN c.Claim_Status IN ('OPEN', 'REOPENED') THEN 1 ELSE 0 END) AS Open_Claims,
            SUM(CASE WHEN c.Claim_Status = 'CLOSED' THEN 1 ELSE 0 END) AS Closed_Claims,
            SUM(c.Total_Incurred) AS Total_Incurred,
            AVG(c.Total_Incurred) AS Avg_Claim_Amount,
            MAX(c.Date_Reported) AS Last_Claim_Date
        FROM dbo.Claim_Register c
        GROUP BY c.Customer_ID
    ),
    base AS (
        SELECT
            cm.Customer_ID,
            cm.Customer_Segment,
            cm.Account_Status,
            cm.Risk_Profile_ID,
            rl.Risk_Tier,
            rl.Territory_Code,
            ISNULL(pa.Total_Policies, 0) AS Total_Policies,
            ISNULL(pa.Active_Policies, 0) AS Active_Policies,
            ISNULL(ca.Total_Claims, 0) AS Total_Claims,
            ISNULL(ca.Open_Claims, 0) AS Open_Claims,
            ISNULL(ca.Closed_Claims, 0) AS Closed_Claims,
            ISNULL(ca.Total_Incurred, 0) AS Total_Incurred,
            ISNULL(ca.Avg_Claim_Amount, 0) AS Avg_Claim_Amount,
            ca.Last_Claim_Date,
            CASE WHEN ca.Last_Claim_Date IS NULL THEN NULL ELSE DATEDIFF(DAY, ca.Last_Claim_Date, CAST(SYSUTCDATETIME() AS DATE)) END AS Days_Since_Last_Claim,
            CASE WHEN pa.First_Issue_Date IS NULL THEN NULL ELSE DATEDIFF(DAY, pa.First_Issue_Date, CAST(SYSUTCDATETIME() AS DATE)) END AS Customer_Tenure_Days,
            RANK() OVER (PARTITION BY cm.Customer_Segment ORDER BY ISNULL(pa.Total_Net_Premium, 0) DESC) AS Segment_Premium_Rank,
            ROW_NUMBER() OVER (PARTITION BY cm.Customer_Segment ORDER BY ISNULL(ca.Total_Incurred, 0) DESC, cm.Customer_ID) AS Segment_Row_Num,
            LEAD(ISNULL(ca.Total_Incurred, 0)) OVER (PARTITION BY cm.Customer_Segment ORDER BY ISNULL(ca.Total_Incurred, 0) DESC, cm.Customer_ID) AS Next_Customer_Incurred
        FROM dbo.Customer_Master cm
        LEFT JOIN policy_agg pa ON pa.Customer_ID = cm.Customer_ID
        LEFT JOIN claim_agg ca ON ca.Customer_ID = cm.Customer_ID
        LEFT JOIN risk_latest rl ON rl.Customer_ID = cm.Customer_ID AND rl.rn = 1
    )
    INSERT INTO dbo.Rpt_Customer360_Retention
    (
        Customer_ID, Customer_Segment, Account_Status, Risk_Profile_ID, Risk_Tier, Territory_Code,
        Total_Policies, Active_Policies, Total_Claims, Open_Claims, Closed_Claims,
        Total_Incurred, Avg_Claim_Amount, Last_Claim_Date, Days_Since_Last_Claim,
        Customer_Tenure_Days, Segment_Premium_Rank, Segment_Row_Num,
        Next_Customer_Incurred, Incurred_Gap_To_Next,
        Retention_Risk_Flag, Churn_Risk_Band, Value_Tier,
        Load_Batch_ID, Load_Timestamp
    )
    SELECT TOP ({int(row_limit)})
        b.Customer_ID,
        b.Customer_Segment,
        b.Account_Status,
        b.Risk_Profile_ID,
        b.Risk_Tier,
        b.Territory_Code,
        b.Total_Policies,
        b.Active_Policies,
        b.Total_Claims,
        b.Open_Claims,
        b.Closed_Claims,
        b.Total_Incurred,
        CAST(b.Avg_Claim_Amount AS DECIMAL(18,2)),
        b.Last_Claim_Date,
        b.Days_Since_Last_Claim,
        b.Customer_Tenure_Days,
        b.Segment_Premium_Rank,
        b.Segment_Row_Num,
        CAST(b.Next_Customer_Incurred AS DECIMAL(18,2)),
        CAST(ISNULL(b.Total_Incurred, 0) - ISNULL(b.Next_Customer_Incurred, 0) AS DECIMAL(18,2)) AS Incurred_Gap_To_Next,
        CASE
            WHEN b.Account_Status IN ('SUSPENDED', 'CLOSED') OR b.Active_Policies = 0 THEN 'Y'
            WHEN b.Days_Since_Last_Claim IS NOT NULL AND b.Days_Since_Last_Claim > 365 THEN 'Y'
            ELSE 'N'
        END AS Retention_Risk_Flag,
        CASE
            WHEN b.Account_Status IN ('SUSPENDED', 'CLOSED') OR b.Active_Policies = 0 THEN 'HIGH'
            WHEN b.Days_Since_Last_Claim IS NOT NULL AND b.Days_Since_Last_Claim > 180 THEN 'MEDIUM'
            ELSE 'LOW'
        END AS Churn_Risk_Band,
        CASE
            WHEN b.Segment_Premium_Rank <= 100 THEN 'HIGH'
            WHEN b.Segment_Premium_Rank <= 1000 THEN 'MEDIUM'
            ELSE 'LOW'
        END AS Value_Tier,
        :batch_id,
        SYSUTCDATETIME()
    FROM base b
    ORDER BY b.Customer_Segment, b.Segment_Row_Num;
    """

    with engine.begin() as conn:
        conn.execute(text("DELETE FROM dbo.Rpt_Customer360_Retention"))
        conn.execute(text(sql), {"batch_id": batch_id})

    return int(pd.read_sql("SELECT COUNT(1) AS c FROM dbo.Rpt_Customer360_Retention", engine).iloc[0]["c"])


def populate_underwriting_quality(engine: Engine, batch_id: int, row_limit: int) -> int:
    sql = f"""
    WITH risk_latest AS (
        SELECT
            r.*,
            ROW_NUMBER() OVER (PARTITION BY r.Customer_ID ORDER BY r.Profile_Effective_Date DESC, r.Risk_Profile_ID DESC) AS rn
        FROM dbo.Risk_Assessment_Profiles r
    ),
    claim_agg AS (
        SELECT
            c.Policy_ID,
            SUM(c.Total_Incurred) AS Policy_Total_Incurred
        FROM dbo.Claim_Register c
        GROUP BY c.Policy_ID
    ),
    base AS (
        SELECT
            p.Policy_ID,
            p.Customer_ID,
            p.Policy_Number,
            p.Line_Of_Business,
            p.Policy_Status,
            p.Lifecycle_Event,
            p.Expiration_Date AS Policy_Expiration_Date,
            rl.Risk_Profile_ID,
            rl.Risk_Tier,
            rl.Underwriting_Score,
            rl.Territory_Code,
            p.Net_Premium,
            p.Gross_Written_Prem,
            ISNULL(ca.Policy_Total_Incurred, 0) AS Total_Incurred,
            CASE WHEN p.Net_Premium = 0 THEN 0 ELSE ISNULL(ca.Policy_Total_Incurred, 0) / NULLIF(p.Net_Premium, 0) END AS Loss_Ratio,
            p.Renewal_Count,
            ROW_NUMBER() OVER (PARTITION BY p.Line_Of_Business ORDER BY p.Net_Premium DESC, p.Policy_ID) AS Lob_Premium_Row_Num,
            RANK() OVER (PARTITION BY ISNULL(rl.Risk_Tier, 'UNKNOWN') ORDER BY CASE WHEN p.Net_Premium = 0 THEN 0 ELSE ISNULL(ca.Policy_Total_Incurred, 0) / NULLIF(p.Net_Premium, 0) END DESC) AS RiskTier_Loss_Rank,
            LEAD(p.Expiration_Date) OVER (PARTITION BY p.Customer_ID ORDER BY p.Expiration_Date, p.Policy_ID) AS Next_Policy_Expiration
        FROM dbo.Policy_Ledger p
        LEFT JOIN claim_agg ca ON ca.Policy_ID = p.Policy_ID
        LEFT JOIN risk_latest rl ON rl.Customer_ID = p.Customer_ID AND rl.rn = 1
    )
    INSERT INTO dbo.Rpt_Underwriting_Portfolio_Quality
    (
        Policy_ID, Customer_ID, Policy_Number, Line_Of_Business, Policy_Status,
        Lifecycle_Event, Policy_Expiration_Date, Risk_Profile_ID, Risk_Tier,
        Underwriting_Score, Territory_Code, Net_Premium, Gross_Written_Prem,
        Total_Incurred, Loss_Ratio, Renewal_Count, Lob_Premium_Row_Num,
        RiskTier_Loss_Rank, Next_Policy_Expiration, Days_To_Next_Expiry,
        Pricing_Adequacy_Flag, Underwriting_Action, Portfolio_Quality_Band,
        Load_Batch_ID, Load_Timestamp
    )
    SELECT TOP ({int(row_limit)})
        b.Policy_ID,
        b.Customer_ID,
        b.Policy_Number,
        b.Line_Of_Business,
        b.Policy_Status,
        b.Lifecycle_Event,
        b.Policy_Expiration_Date,
        b.Risk_Profile_ID,
        b.Risk_Tier,
        b.Underwriting_Score,
        b.Territory_Code,
        b.Net_Premium,
        b.Gross_Written_Prem,
        CAST(b.Total_Incurred AS DECIMAL(18,2)),
        CAST(b.Loss_Ratio AS DECIMAL(18,6)),
        b.Renewal_Count,
        b.Lob_Premium_Row_Num,
        b.RiskTier_Loss_Rank,
        b.Next_Policy_Expiration,
        CASE WHEN b.Next_Policy_Expiration IS NULL THEN NULL ELSE DATEDIFF(DAY, b.Policy_Expiration_Date, b.Next_Policy_Expiration) END AS Days_To_Next_Expiry,
        CASE WHEN b.Loss_Ratio <= 0.60 THEN 'Y' ELSE 'N' END AS Pricing_Adequacy_Flag,
        CASE
            WHEN b.Loss_Ratio > 1.20 OR ISNULL(b.Underwriting_Score, 0) < 400 THEN 'REPRICE_OR_REVIEW'
            WHEN b.Loss_Ratio > 0.85 OR ISNULL(b.Underwriting_Score, 0) < 650 THEN 'MONITOR'
            ELSE 'RETAIN'
        END AS Underwriting_Action,
        CASE
            WHEN b.Loss_Ratio <= 0.60 AND ISNULL(b.Underwriting_Score, 0) >= 700 THEN 'HIGH'
            WHEN b.Loss_Ratio <= 0.90 THEN 'MEDIUM'
            ELSE 'LOW'
        END AS Portfolio_Quality_Band,
        :batch_id,
        SYSUTCDATETIME()
    FROM base b
    ORDER BY b.Line_Of_Business, b.Lob_Premium_Row_Num;
    """

    with engine.begin() as conn:
        conn.execute(text("DELETE FROM dbo.Rpt_Underwriting_Portfolio_Quality"))
        conn.execute(text(sql), {"batch_id": batch_id})

    return int(pd.read_sql("SELECT COUNT(1) AS c FROM dbo.Rpt_Underwriting_Portfolio_Quality", engine).iloc[0]["c"])


def export_table_to_csv(engine: Engine, table_name: str, target_file: Path) -> pd.DataFrame:
    df = pd.read_sql(f"SELECT * FROM {table_name}", engine)
    df.to_csv(target_file, index=False, encoding="utf-8")
    return df


def run_pipeline(output_dir: Path, run_type: str, row_limit: int) -> int:
    output_dir.mkdir(parents=True, exist_ok=True)

    engine = build_engine()
    ensure_reporting_tables(engine)

    if run_type == "INCREMENTAL":
        print("INCREMENTAL mode is enabled for interface compatibility; current implementation refreshes reporting tables in FULL mode.")

    batch_name = f"REPORT_EXPORT_{datetime.now().strftime('%Y%m%d_%H%M%S')}"
    batch_id = start_batch(engine, batch_name=batch_name, run_type=run_type)
    tracker: List[Dict[str, str]] = []
    exported_frames: List[pd.DataFrame] = []

    populate_dispatch = {
        "dbo.Rpt_Claims_Leakage_Fraud": populate_claims_leakage,
        "dbo.Rpt_Customer360_Retention": populate_customer360_retention,
        "dbo.Rpt_Underwriting_Portfolio_Quality": populate_underwriting_quality,
    }

    for report in REPORT_CONFIG:
        start_time = datetime.now()
        file_run_id = None
        csv_path = output_dir / report["csv_name"]
        try:
            row_count = populate_dispatch[report["table_name"]](engine, batch_id, row_limit)
            file_run_id = start_file_run(
                engine,
                batch_id=batch_id,
                source_file=f"{report['table_name']}.sql",
                source_table=report["table_name"],
                rows_in_file=row_count,
            )
            frame = export_table_to_csv(engine, report["table_name"], csv_path)
            frame.insert(0, "Report_Name", report["name"])
            exported_frames.append(frame)
            finish_file_run(
                engine,
                file_run_id=file_run_id,
                status="SUCCESS",
                staged=row_count,
                valid=len(frame),
                rejected=max(0, row_count - len(frame)),
            )
            safe_log_audit(
                engine,
                process_name=report["process_name"],
                source_file=report["csv_name"],
                processed=len(frame),
                rejected=max(0, row_count - len(frame)),
                status="SUCCESS",
                start_time=start_time,
                error_message=None,
            )
        except Exception as ex:
            tracker.append({"table": report["table_name"], "error": str(ex)})
            if file_run_id is not None:
                finish_file_run(
                    engine,
                    file_run_id=file_run_id,
                    status="FAILED",
                    staged=0,
                    valid=0,
                    rejected=0,
                    error_message=str(ex),
                )
            safe_log_audit(
                engine,
                process_name=report["process_name"],
                source_file=report["csv_name"],
                processed=0,
                rejected=0,
                status="FAILED",
                start_time=start_time,
                error_message=str(ex),
            )

    combined_start = datetime.now()
    try:
        if exported_frames:
            combined = pd.concat(exported_frames, ignore_index=True, sort=False)
        else:
            combined = pd.DataFrame()

        combined_file = output_dir / "insurance_reporting_combined.csv"
        file_run_id = start_file_run(
            engine,
            batch_id=batch_id,
            source_file="reporting_combined.csv",
            source_table="dbo.Reporting_Combined",
            rows_in_file=len(combined),
        )
        combined.to_csv(combined_file, index=False, encoding="utf-8")
        finish_file_run(
            engine,
            file_run_id=file_run_id,
            status="SUCCESS",
            staged=len(combined),
            valid=len(combined),
            rejected=0,
        )
        safe_log_audit(
            engine,
            process_name="REVEXP_RPT_COMBINED",
            source_file="insurance_reporting_combined.csv",
            processed=len(combined),
            rejected=0,
            status="SUCCESS",
            start_time=combined_start,
            error_message=None,
        )
    except Exception as ex:
        tracker.append({"table": "dbo.Reporting_Combined", "error": str(ex)})
        safe_log_audit(
            engine,
            process_name="REVEXP_RPT_COMBINED",
            source_file="insurance_reporting_combined.csv",
            processed=0,
            rejected=0,
            status="FAILED",
            start_time=combined_start,
            error_message=str(ex),
        )

    if tracker:
        close_batch(engine, batch_id, "PARTIAL", json.dumps(tracker, separators=(",", ":")))
        print("Reverse ETL completed with errors:")
        for item in tracker:
            print(item)
        return 2

    close_batch(engine, batch_id, "SUCCESS", None)
    print(f"Reverse ETL export completed successfully. CSV files available at: {output_dir}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Reverse ETL reporting export from SQL Server to local CSV files.")
    parser.add_argument("--output-dir", default="data/export", help="Local output directory for CSV files")
    parser.add_argument("--run-type", default="FULL", choices=["FULL", "INCREMENTAL"], help="Export run type")
    parser.add_argument("--row-limit", type=int, default=10000, help="Maximum rows per reporting table")
    args = parser.parse_args()

    return run_pipeline(Path(args.output_dir), args.run_type, args.row_limit)


if __name__ == "__main__":
    raise SystemExit(main())
