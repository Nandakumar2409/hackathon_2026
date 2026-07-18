from pathlib import Path

import pandas as pd
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter


def build_source_to_staging_rows() -> list[dict]:
    rows: list[dict] = []

    def add_block(source_table: str, staging_table: str, mappings: list[tuple[str, str, str]]):
        for src_col, stg_col, logic in mappings:
            rows.append(
                {
                    "source table name": source_table,
                    "source column name": src_col,
                    "transformation logic": logic,
                    "target table name": staging_table,
                    "target column name": stg_col,
                }
            )

    add_block(
        "Risk_Profiles_Source.csv",
        "stg.Risk_Profiles_Work",
        [
            ("RISK_PROFILE_ID", "Risk_Profile_ID", "Direct map; mandatory and unique per file"),
            (
                "CUSTOMER_ID",
                "Customer_ID",
                "Direct map; must exist in customer IDs (current file or existing dbo.Customer_Master)",
            ),
            (
                "RISK_TIER",
                "Risk_Tier",
                "Direct map; allowed values: PREFERRED/STANDARD/SUBSTANDARD/DECLINED",
            ),
            (
                "UNDERWRITING_SCORE",
                "Underwriting_Score",
                "Cast to numeric then int; allowed range 1-1000",
            ),
            ("GEOGRAPHIC_RISK_ZONE", "Geographic_Risk_Zone", "Direct map"),
            (
                "GEO_RISK_SCORE",
                "Geo_Risk_Score",
                "Cast to numeric, validate 0-10, rounded to 2 decimals",
            ),
            ("CATASTROPHE_EXPOSURE", "Catastrophe_Exposure", "Direct map"),
            (
                "PRIOR_CLAIMS_COUNT",
                "Prior_Claims_Count",
                "Cast to numeric then int; must be >= 0",
            ),
            (
                "PRIOR_CLAIMS_AMT",
                "Prior_Claims_Amt",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "YEARS_DRIVING_EXP",
                "Years_Driving_Exp",
                "Cast to numeric; nullable",
            ),
            (
                "MVR_VIOLATIONS",
                "Mvr_Violations",
                "Cast to numeric then int; must be >= 0",
            ),
            (
                "DUI_FLAG",
                "Dui_Flag",
                "Direct map; allowed values: Y/N",
            ),
            (
                "PROPERTY_AGE_YEARS",
                "Property_Age_Years",
                "Cast to numeric; nullable",
            ),
            ("CONSTRUCTION_TYPE", "Construction_Type", "Direct map"),
            (
                "PROTECTION_CLASS",
                "Protection_Class",
                "Cast to numeric then int; allowed range 1-10",
            ),
            (
                "TERRITORY_CODE",
                "Territory_Code",
                "Direct map; regex validation ^TERR-\\d{3}$",
            ),
            (
                "EFFECTIVE_DATE",
                "Profile_Effective_Date",
                "Parse to date",
            ),
            (
                "EXPIRATION_DATE",
                "Profile_Expiration_Date",
                "Parse to date; must be greater than EFFECTIVE_DATE",
            ),
            ("LAST_REVIEW_DATE", "Last_Review_Date", "Parse to date"),
            (
                "REVIEWER_ID",
                "Reviewer_ID",
                "Direct map; regex validation ^UW-\\d{2}$",
            ),
            (
                "RISK_ATTRIBUTES_SER",
                "Risk_Attributes_JSON",
                "Parse brace blocks to JSON using parse_brace_blocks(); reject if malformed",
            ),
            (
                "INSPECTION_RESULTS_SER",
                "Inspection_Results_JSON",
                "Parse to JSON array using parse_inspection(); reject if malformed",
            ),
        ],
    )

    add_block(
        "Customers_Source.csv",
        "stg.Customers_Work",
        [
            ("CUSTOMER_ID", "Customer_ID", "Direct map; mandatory and unique per file"),
            ("FIRST_NAME", "First_Name", "Direct map"),
            ("LAST_NAME", "Last_Name", "Direct map"),
            (
                "DATE_OF_BIRTH",
                "Date_Of_Birth",
                "Parse to date; enforce customer age >= 18",
            ),
            ("GENDER", "Gender", "Direct map; allowed values: M/F/O"),
            (
                "EMAIL",
                "Email",
                "Direct map; regex email format validation",
            ),
            ("PHONE_PRIMARY", "Phone_Primary", "Direct map"),
            ("PHONE_SECONDARY", "Phone_Secondary", "Direct map; nullable"),
            (
                "MAILING_ADDRESS",
                "Mailing_Street",
                "Split by '|' into 5 parts; part[0] mapped to street",
            ),
            (
                "MAILING_ADDRESS",
                "Mailing_City",
                "Split by '|' into 5 parts; part[1] mapped to city",
            ),
            (
                "MAILING_ADDRESS",
                "Mailing_State",
                "Split by '|' into 5 parts; part[2] mapped to state",
            ),
            (
                "MAILING_ADDRESS",
                "Mailing_Zip",
                "Split by '|' into 5 parts; part[3] mapped to zip",
            ),
            (
                "MAILING_ADDRESS",
                "Mailing_Country",
                "Split by '|' into 5 parts; part[4] mapped to country",
            ),
            (
                "RESIDENCE_ADDRESS",
                "Residence_Street",
                "Split by '|' into 5 parts; part[0] mapped to street",
            ),
            (
                "RESIDENCE_ADDRESS",
                "Residence_City",
                "Split by '|' into 5 parts; part[1] mapped to city",
            ),
            (
                "RESIDENCE_ADDRESS",
                "Residence_State",
                "Split by '|' into 5 parts; part[2] mapped to state",
            ),
            (
                "RESIDENCE_ADDRESS",
                "Residence_Zip",
                "Split by '|' into 5 parts; part[3] mapped to zip",
            ),
            (
                "RESIDENCE_ADDRESS",
                "Residence_Country",
                "Split by '|' into 5 parts; part[4] mapped to country",
            ),
            (
                "CUSTOMER_SEGMENT",
                "Customer_Segment",
                "Direct map; allowed values: INDIVIDUAL/COMMERCIAL/HIGH_NET_WORTH",
            ),
            ("OCCUPATION_CODE", "Occupation_Code", "Direct map"),
            ("ANNUAL_INCOME_BAND", "Annual_Income_Band", "Direct map"),
            ("CREDIT_SCORE_RANGE", "Credit_Score_Range", "Direct map"),
            (
                "ACCOUNT_STATUS",
                "Account_Status",
                "Direct map; allowed values: ACTIVE/SUSPENDED/CLOSED",
            ),
            (
                "RISK_PROFILE_ID",
                "Risk_Profile_ID",
                "Direct map; FK must exist in dbo.Risk_Assessment_Profiles",
            ),
            (
                "DEMOGRAPHICS_KV",
                "Demographics_JSON",
                "Parse key=value pairs to JSON using parse_kv_equals(); reject if malformed",
            ),
            (
                "COMMUNICATION_PREFS",
                "Communication_Prefs_JSON",
                "Parse key:value pairs to JSON using parse_kv_colon(); reject if malformed",
            ),
        ],
    )

    add_block(
        "Policies_Source.csv",
        "stg.Policies_Work",
        [
            ("POLICY_ID", "Policy_ID", "Direct map; mandatory and unique per file"),
            (
                "CUSTOMER_ID",
                "Customer_ID",
                "Direct map; FK must exist in dbo.Customer_Master",
            ),
            ("POLICY_NUMBER", "Policy_Number", "Direct map"),
            (
                "LINE_OF_BUSINESS",
                "Line_Of_Business",
                "Direct map; allowed values: AUTO/HOME/LIFE/COMMERCIAL",
            ),
            ("PRODUCT_CODE", "Product_Code", "Direct map"),
            ("PRODUCT_NAME", "Product_Name", "Direct map"),
            (
                "POLICY_STATUS",
                "Policy_Status",
                "Direct map; allowed values: IN_FORCE/LAPSED/CANCELLED/EXPIRED/PENDING",
            ),
            (
                "LIFECYCLE_EVENT",
                "Lifecycle_Event",
                "Direct map; allowed values: NEW_BUSINESS/RENEWAL/ENDORSEMENT/CANCEL",
            ),
            ("EFFECTIVE_DATE", "Effective_Date", "Parse to date"),
            (
                "EXPIRATION_DATE",
                "Expiration_Date",
                "Parse to date; must be greater than EFFECTIVE_DATE",
            ),
            ("ISSUE_DATE", "Issue_Date", "Parse to date"),
            ("CANCELLATION_DATE", "Cancellation_Date", "Parse to date; nullable"),
            ("CANCELLATION_REASON", "Cancellation_Reason", "Direct map; nullable"),
            (
                "TERM_MONTHS",
                "Term_Months",
                "Cast to numeric then int; allowed values: 6 or 12",
            ),
            (
                "GROSS_WRITTEN_PREM",
                "Gross_Written_Prem",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "NET_PREMIUM",
                "Net_Premium",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "POLICY_TAX",
                "Policy_Tax",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "COMMISSION_AMT",
                "Commission_Amt",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "COMMISSION_PCT",
                "Commission_Pct",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "AGENT_BROKER_ID",
                "Agent_Broker_ID",
                "Direct map; regex validation ^BRK-\\d{3}$",
            ),
            (
                "UNDERWRITER_ID",
                "Underwriter_ID",
                "Direct map; regex validation ^UW-\\d{2}$",
            ),
            (
                "PAYMENT_PLAN",
                "Payment_Plan",
                "Direct map; allowed values: ANNUAL/SEMI_ANNUAL/QUARTERLY/MONTHLY",
            ),
            (
                "BILLING_METHOD",
                "Billing_Method",
                "Direct map; allowed values: EFT/CREDIT_CARD/INVOICE",
            ),
            (
                "RENEWAL_COUNT",
                "Renewal_Count",
                "Cast to numeric then int",
            ),
            (
                "COVERAGE_DETAILS_SER",
                "Coverage_Details_JSON",
                "Parse coverage tokens to JSON using parse_coverage(); reject if malformed",
            ),
            (
                "ENDORSEMENTS_HIST",
                "Endorsements_Hist_JSON",
                "Parse endorsement history to JSON using parse_endorsements(); blank -> []",
            ),
        ],
    )

    add_block(
        "Claims_Source.csv",
        "stg.Claims_Work",
        [
            ("CLAIM_ID", "Claim_ID", "Direct map; mandatory and unique per file"),
            (
                "POLICY_ID",
                "Policy_ID",
                "Direct map; FK must exist in dbo.Policy_Ledger",
            ),
            (
                "CUSTOMER_ID",
                "Customer_ID",
                "Direct map; FK must exist in dbo.Customer_Master",
            ),
            ("CLAIM_NUMBER", "Claim_Number", "Direct map"),
            ("DATE_OF_LOSS", "Date_Of_Loss", "Parse to date"),
            (
                "DATE_REPORTED",
                "Date_Reported",
                "Parse to date; must be >= DATE_OF_LOSS",
            ),
            ("DATE_CLOSED", "Date_Closed", "Parse to date; nullable"),
            (
                "CLAIM_STATUS",
                "Claim_Status",
                "Direct map; allowed values: OPEN/CLOSED/REOPENED/DENIED/SUBROGATION",
            ),
            (
                "LOSS_TYPE",
                "Loss_Type",
                "Direct map; allowed values: COLLISION/THEFT/FIRE/WATER/LIABILITY/OTHER",
            ),
            ("CAUSE_OF_LOSS", "Cause_Of_Loss", "Direct map"),
            (
                "LOSS_LOCATION",
                "Loss_Street",
                "Split by '|' into 6 parts; part[0] mapped to street",
            ),
            (
                "LOSS_LOCATION",
                "Loss_City",
                "Split by '|' into 6 parts; part[1] mapped to city",
            ),
            (
                "LOSS_LOCATION",
                "Loss_State",
                "Split by '|' into 6 parts; part[2] mapped to state",
            ),
            (
                "LOSS_LOCATION",
                "Loss_Zip",
                "Split by '|' into 6 parts; part[3] mapped to zip",
            ),
            (
                "LOSS_LOCATION",
                "Loss_Latitude",
                "Split by '|' then cast part[4] to numeric; final row retained only if latitude and longitude are non-null",
            ),
            (
                "LOSS_LOCATION",
                "Loss_Longitude",
                "Split by '|' then cast part[5] to numeric; final row retained only if latitude and longitude are non-null",
            ),
            (
                "CLAIMINANT_NAME",
                "Claimant_Name",
                "Direct map from source typo column CLAIMINANT_NAME",
            ),
            (
                "CLAIMANT_TYPE",
                "Claimant_Type",
                "Direct map; allowed values: INSURED/THIRD_PARTY",
            ),
            (
                "PAID_LOSS_AMT",
                "Paid_Loss_Amt",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "PAID_EXPENSE_AMT",
                "Paid_Expense_Amt",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "OUTSTANDING_RESERVE",
                "Outstanding_Reserve",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "TOTAL_INCURRED",
                "Total_Incurred",
                "Cast to numeric; must be >= 0 and equal (PAID_LOSS_AMT + PAID_EXPENSE_AMT + OUTSTANDING_RESERVE); rounded to 2 decimals",
            ),
            (
                "DEDUCTIBLE_APPLIED",
                "Deductible_Applied",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "SUBROGATION_AMT",
                "Subrogation_Amt",
                "Cast to numeric; must be >= 0; rounded to 2 decimals",
            ),
            (
                "ADJUSTER_ID",
                "Adjuster_ID",
                "Direct map; regex validation ^ADJ-\\d{3}$",
            ),
            (
                "LITIGATION_FLAG",
                "Litigation_Flag",
                "Direct map; allowed values: Y/N",
            ),
            (
                "FAULT_PERCENTAGE",
                "Fault_Percentage",
                "Cast to numeric then int; allowed range 0-100",
            ),
            ("COVERAGE_CODE_APPLIED", "Coverage_Code_Applied", "Direct map"),
            (
                "SIU_REFERRAL_FLAG",
                "Siu_Referral_Flag",
                "Direct map; allowed values: Y/N",
            ),
            (
                "CLAIM_PAYMENTS_SER",
                "Claim_Payments_JSON",
                "Parse payment events to JSON using parse_claim_payments(); reject if malformed",
            ),
            (
                "VEHICLE_PROPERTY_SER",
                "Vehicle_Property_JSON",
                "Parse key=value pairs to JSON using parse_kv_equals(); reject if malformed",
            ),
        ],
    )

    return rows


def build_staging_to_target_rows() -> list[dict]:
    rows: list[dict] = []

    tables = [
        (
            "stg.Risk_Profiles_Work",
            "dbo.Risk_Assessment_Profiles",
            "Risk_Profile_ID",
            [
                "Risk_Profile_ID",
                "Customer_ID",
                "Risk_Tier",
                "Underwriting_Score",
                "Geographic_Risk_Zone",
                "Geo_Risk_Score",
                "Catastrophe_Exposure",
                "Prior_Claims_Count",
                "Prior_Claims_Amt",
                "Years_Driving_Exp",
                "Mvr_Violations",
                "Dui_Flag",
                "Property_Age_Years",
                "Construction_Type",
                "Protection_Class",
                "Territory_Code",
                "Profile_Effective_Date",
                "Profile_Expiration_Date",
                "Last_Review_Date",
                "Reviewer_ID",
                "Risk_Attributes_JSON",
                "Inspection_Results_JSON",
            ],
        ),
        (
            "stg.Customers_Work",
            "dbo.Customer_Master",
            "Customer_ID",
            [
                "Customer_ID",
                "First_Name",
                "Last_Name",
                "Date_Of_Birth",
                "Gender",
                "Email",
                "Phone_Primary",
                "Phone_Secondary",
                "Mailing_Street",
                "Mailing_City",
                "Mailing_State",
                "Mailing_Zip",
                "Mailing_Country",
                "Residence_Street",
                "Residence_City",
                "Residence_State",
                "Residence_Zip",
                "Residence_Country",
                "Customer_Segment",
                "Occupation_Code",
                "Annual_Income_Band",
                "Credit_Score_Range",
                "Account_Status",
                "Risk_Profile_ID",
                "Demographics_JSON",
                "Communication_Prefs_JSON",
            ],
        ),
        (
            "stg.Policies_Work",
            "dbo.Policy_Ledger",
            "Policy_ID",
            [
                "Policy_ID",
                "Customer_ID",
                "Policy_Number",
                "Line_Of_Business",
                "Product_Code",
                "Product_Name",
                "Policy_Status",
                "Lifecycle_Event",
                "Effective_Date",
                "Expiration_Date",
                "Issue_Date",
                "Cancellation_Date",
                "Cancellation_Reason",
                "Term_Months",
                "Gross_Written_Prem",
                "Net_Premium",
                "Policy_Tax",
                "Commission_Amt",
                "Commission_Pct",
                "Agent_Broker_ID",
                "Underwriter_ID",
                "Payment_Plan",
                "Billing_Method",
                "Renewal_Count",
                "Coverage_Details_JSON",
                "Endorsements_Hist_JSON",
            ],
        ),
        (
            "stg.Claims_Work",
            "dbo.Claim_Register",
            "Claim_ID",
            [
                "Claim_ID",
                "Policy_ID",
                "Customer_ID",
                "Claim_Number",
                "Date_Of_Loss",
                "Date_Reported",
                "Date_Closed",
                "Claim_Status",
                "Loss_Type",
                "Cause_Of_Loss",
                "Loss_Street",
                "Loss_City",
                "Loss_State",
                "Loss_Zip",
                "Loss_Latitude",
                "Loss_Longitude",
                "Claimant_Name",
                "Claimant_Type",
                "Paid_Loss_Amt",
                "Paid_Expense_Amt",
                "Outstanding_Reserve",
                "Total_Incurred",
                "Deductible_Applied",
                "Subrogation_Amt",
                "Adjuster_ID",
                "Litigation_Flag",
                "Fault_Percentage",
                "Coverage_Code_Applied",
                "Siu_Referral_Flag",
                "Claim_Payments_JSON",
                "Vehicle_Property_JSON",
            ],
        ),
    ]

    for stage_table, target_table, key_col, columns in tables:
        for col in columns:
            logic = (
                f"MERGE from {stage_table} to {target_table} by key {key_col}; "
                "UPDATE when value changes, INSERT when target key does not exist"
            )
            if col != key_col:
                logic += "; on update target Modified_Date is refreshed"
            rows.append(
                {
                    "source table name": stage_table,
                    "source column name": col,
                    "transformation logic": logic,
                    "target table name": target_table,
                    "target column name": col,
                }
            )

    return rows


def build_business_scenarios() -> list[dict]:
    return [
        {
            "scenario id": "BS-01",
            "business scenario": "Risk profile ingestion and underwriting alignment",
            "business objective": "Capture risk profile changes and support accurate underwriting decisions for valid customers",
            "source data": "Risk_Profiles_Source.csv",
            "key business rules": "Only valid risk tiers, score ranges, reviewer/territory formats, and valid customer references are loaded",
            "target outcome": "Upserted into dbo.Risk_Assessment_Profiles with parsed risk/inspection JSON",
        },
        {
            "scenario id": "BS-02",
            "business scenario": "Customer onboarding and profile enrichment",
            "business objective": "Maintain a clean and contactable customer master with demographic and communication preference structures",
            "source data": "Customers_Source.csv",
            "key business rules": "Adult customers only, email format validation, segment/status controls, valid risk profile FK, and address decomposition",
            "target outcome": "Upserted into dbo.Customer_Master for downstream policy and claims linkage",
        },
        {
            "scenario id": "BS-03",
            "business scenario": "Policy lifecycle and premium accounting",
            "business objective": "Track policy lifecycle events and financial attributes for operational and actuarial reporting",
            "source data": "Policies_Source.csv",
            "key business rules": "Valid customer FK, LOB/status/event/payment controls, positive financials, term constraints, and JSON coverage/endorsement parsing",
            "target outcome": "Upserted into dbo.Policy_Ledger with structured coverage and endorsement history",
        },
        {
            "scenario id": "BS-04",
            "business scenario": "Claims operations, financial reserve tracking, and fraud indicators",
            "business objective": "Enable timely claims management with reserve/paid balance controls and investigation flags",
            "source data": "Claims_Source.csv",
            "key business rules": "Valid customer and policy FK, date sequencing, incurred amount reconciliation, adjuster and status controls, geolocation completeness",
            "target outcome": "Upserted into dbo.Claim_Register with structured payment history and property/vehicle details",
        },
        {
            "scenario id": "BS-05",
            "business scenario": "Data quality exception handling and operational auditability",
            "business objective": "Provide traceability for rejected records and ETL execution outcomes for compliance and support",
            "source data": "All four source files",
            "key business rules": "Failed DQ rows are logged to etl.Row_Rejection with business key, reject code/reason, and raw payload JSON",
            "target outcome": "Operational lineage available via etl.Batch_Run, etl.File_Run, and dbo.Audit_Process_Log",
        },
    ]


def classify_domain(source_table: str, target_table: str) -> str:
    text = f"{source_table} {target_table}".lower()
    if "risk" in text:
        return "Risk"
    if "customer" in text:
        return "Customer"
    if "policy" in text:
        return "Policy"
    if "claim" in text:
        return "Claim"
    return "Other"


def with_domain(df: pd.DataFrame) -> pd.DataFrame:
    out = df.copy()
    out["domain"] = out.apply(
        lambda r: classify_domain(str(r["source table name"]), str(r["target table name"])),
        axis=1,
    )
    return out


def build_summary_df(src_to_stg_df: pd.DataFrame, stg_to_tgt_df: pd.DataFrame, scenario_df: pd.DataFrame) -> pd.DataFrame:
    combined = pd.concat([src_to_stg_df, stg_to_tgt_df], ignore_index=True)
    critical_mask = combined["transformation logic"].str.contains(
        "allowed values|must be|reject|regex|range|>=|<=|equal|Parse|Cast",
        case=False,
        regex=True,
    )
    fk_mask = combined["transformation logic"].str.contains("FK must exist", case=False, regex=False)

    domain_counts = with_domain(combined).groupby("domain").size().to_dict()

    rows = [
        {"section": "Overview", "metric": "Pipeline", "value": "Source CSV -> Staging Work Tables -> ODS Target Tables"},
        {"section": "Overview", "metric": "Source to staging mappings", "value": str(len(src_to_stg_df))},
        {"section": "Overview", "metric": "Staging to target mappings", "value": str(len(stg_to_tgt_df))},
        {"section": "Overview", "metric": "Total mapping rows", "value": str(len(combined))},
        {"section": "Overview", "metric": "Business scenarios", "value": str(len(scenario_df))},
        {"section": "Data Quality", "metric": "Critical DQ/transformation rules", "value": str(int(critical_mask.sum()))},
        {"section": "Dependencies", "metric": "FK dependency mappings", "value": str(int(fk_mask.sum()))},
        {"section": "Domain Coverage", "metric": "Risk mappings", "value": str(domain_counts.get("Risk", 0))},
        {"section": "Domain Coverage", "metric": "Customer mappings", "value": str(domain_counts.get("Customer", 0))},
        {"section": "Domain Coverage", "metric": "Policy mappings", "value": str(domain_counts.get("Policy", 0))},
        {"section": "Domain Coverage", "metric": "Claim mappings", "value": str(domain_counts.get("Claim", 0))},
    ]
    return pd.DataFrame(rows)


def style_header(ws) -> None:
    header_fill = PatternFill(start_color="1F4E78", end_color="1F4E78", fill_type="solid")
    for cell in ws[1]:
        cell.font = Font(color="FFFFFF", bold=True)
        cell.fill = header_fill
        cell.alignment = Alignment(vertical="top", wrap_text=True)


def apply_mapping_highlights(ws, df: pd.DataFrame) -> None:
    logic_col = list(df.columns).index("transformation logic") + 1
    critical_fill = PatternFill(start_color="FCE4D6", end_color="FCE4D6", fill_type="solid")
    fk_fill = PatternFill(start_color="D9E1F2", end_color="D9E1F2", fill_type="solid")

    for row_idx in range(2, len(df) + 2):
        text = str(ws.cell(row=row_idx, column=logic_col).value or "").lower()
        is_fk = "fk must exist" in text
        is_critical = any(
            token in text
            for token in [
                "allowed values",
                "must be",
                "reject",
                "regex",
                "range",
                "parse",
                "cast",
                ">=",
                "<=",
                "equal",
            ]
        )
        if is_fk:
            ws.cell(row=row_idx, column=logic_col).fill = fk_fill
        elif is_critical:
            ws.cell(row=row_idx, column=logic_col).fill = critical_fill


def add_domain_sheets(writer: pd.ExcelWriter, source_to_staging_df: pd.DataFrame, staging_to_target_df: pd.DataFrame) -> None:
    combined = pd.concat([source_to_staging_df, staging_to_target_df], ignore_index=True)
    combined = with_domain(combined)

    for domain in ["Risk", "Customer", "Policy", "Claim"]:
        domain_df = combined.loc[combined["domain"] == domain, [
            "source table name",
            "source column name",
            "transformation logic",
            "target table name",
            "target column name",
        ]].reset_index(drop=True)

        sheet_name = f"{domain}_Mapping"
        domain_df.to_excel(writer, index=False, sheet_name=sheet_name)
        auto_fit_columns(writer, sheet_name, domain_df)
        ws = writer.sheets[sheet_name]
        style_header(ws)
        apply_mapping_highlights(ws, domain_df)


def auto_fit_columns(writer: pd.ExcelWriter, sheet_name: str, df: pd.DataFrame) -> None:
    ws = writer.sheets[sheet_name]
    ws.freeze_panes = "A2"
    for idx, col in enumerate(df.columns, start=1):
        max_len = max(len(str(col)), *(len(str(v)) for v in df[col].head(200).tolist()))
        ws.column_dimensions[get_column_letter(idx)].width = min(max(20, max_len + 2), 80)


def main() -> None:
    project_root = Path(__file__).resolve().parents[1]
    output_path = project_root / "docs" / "source_staging_target_mapping.xlsx"

    src_to_stg_df = pd.DataFrame(build_source_to_staging_rows())
    stg_to_tgt_df = pd.DataFrame(build_staging_to_target_rows())
    scenario_df = pd.DataFrame(build_business_scenarios())
    summary_df = build_summary_df(src_to_stg_df, stg_to_tgt_df, scenario_df)

    with pd.ExcelWriter(output_path, engine="openpyxl") as writer:
        summary_df.to_excel(writer, index=False, sheet_name="Summary")
        src_to_stg_df.to_excel(writer, index=False, sheet_name="Source_to_Staging")
        stg_to_tgt_df.to_excel(writer, index=False, sheet_name="Staging_to_Target")
        scenario_df.to_excel(writer, index=False, sheet_name="Business_Scenarios")

        auto_fit_columns(writer, "Summary", summary_df)
        auto_fit_columns(writer, "Source_to_Staging", src_to_stg_df)
        auto_fit_columns(writer, "Staging_to_Target", stg_to_tgt_df)
        auto_fit_columns(writer, "Business_Scenarios", scenario_df)

        style_header(writer.sheets["Summary"])
        style_header(writer.sheets["Source_to_Staging"])
        style_header(writer.sheets["Staging_to_Target"])
        style_header(writer.sheets["Business_Scenarios"])

        apply_mapping_highlights(writer.sheets["Source_to_Staging"], src_to_stg_df)
        apply_mapping_highlights(writer.sheets["Staging_to_Target"], stg_to_tgt_df)

        add_domain_sheets(writer, src_to_stg_df, stg_to_tgt_df)

    print(f"Created mapping workbook: {output_path}")
    print(f"Summary rows: {len(summary_df)}")
    print(f"Source_to_Staging rows: {len(src_to_stg_df)}")
    print(f"Staging_to_Target rows: {len(stg_to_tgt_df)}")
    print(f"Business_Scenarios rows: {len(scenario_df)}")


if __name__ == "__main__":
    main()
