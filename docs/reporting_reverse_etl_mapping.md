# Reverse ETL Mapping Document

## Scope
This document defines mapping for the DB-to-file reporting pipeline from SQL Server database `insurance-db` to local CSV targets under `data/export`.

Use cases:
1. Claims Leakage & Fraud Signals
2. Customer 360 Retention
3. Underwriting Portfolio Quality

Window functions used in transformations:
1. ROW_NUMBER
2. RANK
3. LEAD

---

## Target 1: dbo.Rpt_Claims_Leakage_Fraud -> claims_leakage_fraud_signals.csv

| Source Table(s) | Source Column(s) | Target Column | Transformation Logic | Business Rule |
|---|---|---|---|---|
| dbo.Claim_Register | Claim_ID | Claim_ID | Direct map | Mandatory key |
| dbo.Claim_Register | Policy_ID | Policy_ID | Direct map | Mandatory key |
| dbo.Claim_Register | Customer_ID | Customer_ID | Direct map | Mandatory key |
| dbo.Claim_Register | Claim_Number | Claim_Number | Direct map | - |
| dbo.Claim_Register | Date_Of_Loss | Date_Of_Loss | Direct map | - |
| dbo.Claim_Register | Date_Reported | Date_Reported | Direct map | - |
| dbo.Claim_Register | Claim_Status | Claim_Status | Direct map | - |
| dbo.Claim_Register | Loss_Type | Loss_Type | Direct map | - |
| dbo.Policy_Ledger | Line_Of_Business | Line_Of_Business | Left join by Policy_ID | - |
| dbo.Risk_Assessment_Profiles | Risk_Tier | Risk_Tier | Latest row per customer using `ROW_NUMBER() OVER (PARTITION BY Customer_ID ORDER BY Profile_Effective_Date DESC)` | Most recent risk profile snapshot |
| dbo.Risk_Assessment_Profiles | Territory_Code | Territory_Code | Same latest-profile join logic | - |
| dbo.Claim_Register | Total_Incurred | Total_Incurred | Direct map | - |
| dbo.Claim_Register | Paid_Loss_Amt | Paid_Loss_Amt | Direct map | - |
| dbo.Claim_Register | Outstanding_Reserve | Outstanding_Reserve | Direct map | - |
| dbo.Claim_Register | Fault_Percentage | Fault_Percentage | Direct map | - |
| dbo.Claim_Register | Date_Reported, Claim_ID | Claim_Sequence_Num | `ROW_NUMBER() OVER (PARTITION BY Customer_ID ORDER BY Date_Reported, Claim_ID)` | Claim chronology per customer |
| dbo.Claim_Register | Loss_Type, Total_Incurred | Loss_Type_Severity_Rank | `RANK() OVER (PARTITION BY Loss_Type ORDER BY Total_Incurred DESC)` | Severity ranking by loss type |
| dbo.Claim_Register | Date_Reported | Next_Claim_Date | `LEAD(Date_Reported) OVER (PARTITION BY Customer_ID ORDER BY Date_Reported, Claim_ID)` | Next-claim projection |
| Derived | Date_Reported, Next_Claim_Date | Days_To_Next_Claim | `DATEDIFF(DAY, Date_Reported, Next_Claim_Date)` | Used for repeat-claim logic |
| Derived | Total_Incurred, Fault_Percentage | High_Severity_Flag | CASE WHEN Total_Incurred >= 25000 OR Fault_Percentage >= 80 THEN 'Y' ELSE 'N' END | High severity indicator |
| Derived | Days_To_Next_Claim | Rapid_Repeat_Flag | CASE WHEN Days_To_Next_Claim <= 45 THEN 'Y' ELSE 'N' END | Rapid repeat indicator |
| Derived | Above flags and thresholds | Fraud_Risk_Band | CASE HIGH/MEDIUM/LOW | Fraud leakage risk segmentation |
| Runtime | Batch metadata | Load_Batch_ID | Input parameter | Lineage |
| Runtime | System clock | Load_Timestamp | `SYSUTCDATETIME()` | Lineage |

---

## Target 2: dbo.Rpt_Customer360_Retention -> customer360_retention.csv

| Source Table(s) | Source Column(s) | Target Column | Transformation Logic | Business Rule |
|---|---|---|---|---|
| dbo.Customer_Master | Customer_ID | Customer_ID | Direct map | Mandatory key |
| dbo.Customer_Master | Customer_Segment | Customer_Segment | Direct map | Segmentation anchor |
| dbo.Customer_Master | Account_Status | Account_Status | Direct map | Retention risk signal |
| dbo.Customer_Master | Risk_Profile_ID | Risk_Profile_ID | Direct map | - |
| dbo.Risk_Assessment_Profiles | Risk_Tier | Risk_Tier | Latest row per customer using `ROW_NUMBER` strategy | Most recent risk lens |
| dbo.Risk_Assessment_Profiles | Territory_Code | Territory_Code | Same latest-profile strategy | - |
| dbo.Policy_Ledger | Policy rows per customer | Total_Policies | `COUNT(1)` grouped by Customer_ID | Coverage depth |
| dbo.Policy_Ledger | Policy_Status | Active_Policies | `SUM(CASE WHEN Policy_Status IN ('IN_FORCE','PENDING') THEN 1 END)` | Active engagement |
| dbo.Claim_Register | Claim rows per customer | Total_Claims | `COUNT(1)` grouped by Customer_ID | Claim intensity |
| dbo.Claim_Register | Claim_Status | Open_Claims | Conditional count | Operational load |
| dbo.Claim_Register | Claim_Status | Closed_Claims | Conditional count | Closure behavior |
| dbo.Claim_Register | Total_Incurred | Total_Incurred | Aggregate sum | Loss exposure |
| dbo.Claim_Register | Total_Incurred | Avg_Claim_Amount | Aggregate avg | Average severity |
| dbo.Claim_Register | Date_Reported | Last_Claim_Date | `MAX(Date_Reported)` | Recency basis |
| Derived | Last_Claim_Date | Days_Since_Last_Claim | `DATEDIFF(DAY, Last_Claim_Date, SYSUTCDATETIME())` | Inactivity signal |
| dbo.Policy_Ledger | Issue_Date | Customer_Tenure_Days | `DATEDIFF(DAY, MIN(Issue_Date), SYSUTCDATETIME())` | Tenure metric |
| dbo.Policy_Ledger + segment | Total_Net_Premium | Segment_Premium_Rank | `RANK() OVER (PARTITION BY Customer_Segment ORDER BY Total_Net_Premium DESC)` | Relative value ranking |
| dbo.Claim_Register + segment | Total_Incurred | Segment_Row_Num | `ROW_NUMBER() OVER (PARTITION BY Customer_Segment ORDER BY Total_Incurred DESC, Customer_ID)` | Segment ordering |
| dbo.Claim_Register + segment | Total_Incurred | Next_Customer_Incurred | `LEAD(Total_Incurred) OVER (PARTITION BY Customer_Segment ORDER BY Total_Incurred DESC, Customer_ID)` | Peer comparison |
| Derived | Total_Incurred, Next_Customer_Incurred | Incurred_Gap_To_Next | Difference | Segment delta |
| Derived | Account_Status, Active_Policies, Days_Since_Last_Claim | Retention_Risk_Flag | CASE WHEN suspended/closed/no active/long inactivity THEN 'Y' ELSE 'N' | Retention risk |
| Derived | Same inputs | Churn_Risk_Band | CASE HIGH/MEDIUM/LOW | Churn risk stratification |
| Derived | Segment_Premium_Rank | Value_Tier | CASE HIGH/MEDIUM/LOW | Customer value tier |
| Runtime | Batch metadata | Load_Batch_ID | Input parameter | Lineage |
| Runtime | System clock | Load_Timestamp | `SYSUTCDATETIME()` | Lineage |

---

## Target 3: dbo.Rpt_Underwriting_Portfolio_Quality -> underwriting_portfolio_quality.csv

| Source Table(s) | Source Column(s) | Target Column | Transformation Logic | Business Rule |
|---|---|---|---|---|
| dbo.Policy_Ledger | Policy_ID | Policy_ID | Direct map | Mandatory key |
| dbo.Policy_Ledger | Customer_ID | Customer_ID | Direct map | Mandatory key |
| dbo.Policy_Ledger | Policy_Number | Policy_Number | Direct map | - |
| dbo.Policy_Ledger | Line_Of_Business | Line_Of_Business | Direct map | Portfolio split |
| dbo.Policy_Ledger | Policy_Status | Policy_Status | Direct map | - |
| dbo.Policy_Ledger | Lifecycle_Event | Lifecycle_Event | Direct map | - |
| dbo.Policy_Ledger | Expiration_Date | Policy_Expiration_Date | Direct map | Renewal horizon basis |
| dbo.Risk_Assessment_Profiles | Risk_Profile_ID | Risk_Profile_ID | Latest row per customer using `ROW_NUMBER` strategy | Most recent risk profile reference |
| dbo.Risk_Assessment_Profiles | Risk_Tier | Risk_Tier | Latest row per customer using `ROW_NUMBER` strategy | Current underwriting segment |
| dbo.Risk_Assessment_Profiles | Underwriting_Score | Underwriting_Score | Same latest-profile strategy | Score-based risk |
| dbo.Risk_Assessment_Profiles | Territory_Code | Territory_Code | Same latest-profile strategy | Geo lens |
| dbo.Policy_Ledger | Net_Premium | Net_Premium | Direct map | - |
| dbo.Policy_Ledger | Gross_Written_Prem | Gross_Written_Prem | Direct map | - |
| dbo.Claim_Register | Total_Incurred by Policy_ID | Total_Incurred | Aggregated sum by policy | Loss exposure |
| Derived | Total_Incurred, Net_Premium | Loss_Ratio | `Total_Incurred / NULLIF(Net_Premium,0)` | Profitability proxy |
| dbo.Policy_Ledger | Renewal_Count | Renewal_Count | Direct map | Retention continuity |
| dbo.Policy_Ledger + LOB | Net_Premium | Lob_Premium_Row_Num | `ROW_NUMBER() OVER (PARTITION BY Line_Of_Business ORDER BY Net_Premium DESC, Policy_ID)` | LOB ordering |
| Derived + Risk Tier | Loss_Ratio | RiskTier_Loss_Rank | `RANK() OVER (PARTITION BY Risk_Tier ORDER BY Loss_Ratio DESC)` | Risk-tier stress ranking |
| dbo.Policy_Ledger | Expiration_Date | Next_Policy_Expiration | `LEAD(Expiration_Date) OVER (PARTITION BY Customer_ID ORDER BY Expiration_Date, Policy_ID)` | Renewal projection |
| Derived | Policy_Expiration_Date, Next_Policy_Expiration | Days_To_Next_Expiry | `DATEDIFF(DAY, Policy_Expiration_Date, Next_Policy_Expiration)` | Gap metric |
| Derived | Loss_Ratio | Pricing_Adequacy_Flag | CASE WHEN Loss_Ratio <= 0.60 THEN 'Y' ELSE 'N' END | Pricing fitness |
| Derived | Loss_Ratio, Underwriting_Score | Underwriting_Action | CASE REPRICE_OR_REVIEW / MONITOR / RETAIN | Action recommendation |
| Derived | Loss_Ratio, Underwriting_Score | Portfolio_Quality_Band | CASE HIGH/MEDIUM/LOW | Portfolio quality tier |
| Runtime | Batch metadata | Load_Batch_ID | Input parameter | Lineage |
| Runtime | System clock | Load_Timestamp | `SYSUTCDATETIME()` | Lineage |

---

## Output Contract

Local target files generated by reverse ETL:
1. data/export/claims_leakage_fraud_signals.csv
2. data/export/customer360_retention.csv
3. data/export/underwriting_portfolio_quality.csv
4. data/export/insurance_reporting_combined.csv

Combined output includes all records from the three report tables with an added `Report_Name` lineage column.
