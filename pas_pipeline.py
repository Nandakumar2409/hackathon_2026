#!/usr/bin/env python3
"""
PAS Insurance Pipeline (Generator + Loader) - single-file production-grade CLI.

Commands:
  - generate : generate 4 source CSVs (customers, policies, claims, risk profiles)
  - load     : load from CSVs into Snowflake with SCD2 logic
  - run      : generate then load
  - apply-ddl: apply DDL file to Snowflake (optional)

Environment variables (required for Snowflake):
  SNOWFLAKE_ACCOUNT
  SNOWFLAKE_USER
  SNOWFLAKE_PASSWORD
  SNOWFLAKE_WAREHOUSE
  SNOWFLAKE_DATABASE
  SNOWFLAKE_SCHEMA
  SNOWFLAKE_ROLE

Optional:
  SNOWFLAKE_QUERY_TAG
"""

from __future__ import annotations

import argparse
import csv
import dataclasses
import json
import logging
import os
import random
import re
import sys
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

# External dependency
try:
    import snowflake.connector  # type: ignore
except Exception as e:
    snowflake = None  # noqa
    _snowflake_import_error = e


# =============================================================================
# Logging
# =============================================================================

def setup_logging(log_level: str, log_file: Optional[Path] = None) -> logging.Logger:
    logger = logging.getLogger("pas_pipeline")
    logger.setLevel(getattr(logging, log_level.upper(), logging.INFO))
    logger.handlers.clear()
    logger.propagate = False

    fmt = logging.Formatter(
        fmt="%(asctime)s.%(msecs)03dZ %(levelname)s %(name)s - %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    sh = logging.StreamHandler(sys.stdout)
    sh.setFormatter(fmt)
    logger.addHandler(sh)

    if log_file:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        fh = logging.FileHandler(log_file, encoding="utf-8")
        fh.setFormatter(fmt)
        logger.addHandler(fh)

    return logger


# =============================================================================
# Config
# =============================================================================

@dataclass(frozen=True)
class SnowflakeConfig:
    account: str
    user: str
    password: str
    warehouse: str
    database: str
    schema: str
    role: str
    query_tag: Optional[str] = None


@dataclass(frozen=True)
class PipelineConfig:
    out_dir: Path = Path("./pas_source_out")
    n_per_file: int = 125_000
    seed: int = 42
    ddl_file: Path = Path("./Insurance Policy Administration - DDL(Target).txt")

    # Staging
    stage_name: str = "PAS_PIPELINE_STAGE"
    file_format_name: str = "PAS_PIPELINE_CSV_FF"

    # Target table names (must match your DDL)
    dim_customers: str = "DIM_CUSTOMERS"
    dim_policies: str = "DIM_POLICIES"
    dim_risk: str = "DIM_RISK_FACTORS"
    fact_txns: str = "FACT_POLICY_TRANSACTIONS"

    # Source filenames (generated)
    customers_csv: str = "Customers_Source.csv"
    policies_csv: str = "Policies_Source.csv"
    claims_csv: str = "Claims_Source.csv"
    risk_csv: str = "Risk_Profiles_Source.csv"


def env_required(name: str) -> str:
    val = os.getenv(name)
    if not val:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return val


def load_snowflake_config_from_env() -> SnowflakeConfig:
    return SnowflakeConfig(
        account=env_required("SNOWFLAKE_ACCOUNT"),
        user=env_required("SNOWFLAKE_USER"),
        password=env_required("SNOWFLAKE_PASSWORD"),
        warehouse=env_required("SNOWFLAKE_WAREHOUSE"),
        database=env_required("SNOWFLAKE_DATABASE"),
        schema=env_required("SNOWFLAKE_SCHEMA"),
        role=env_required("SNOWFLAKE_ROLE"),
        query_tag=os.getenv("SNOWFLAKE_QUERY_TAG"),
    )


# =============================================================================
# Common helpers (safe parsing)
# =============================================================================

def utc_now_ts() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)  # snowflake connector ok


def safe_int(x: str, default: Optional[int] = None) -> Optional[int]:
    x = (x or "").strip()
    if x == "":
        return default
    try:
        return int(float(x))
    except Exception:
        return default


def safe_float(x: str, default: Optional[float] = None) -> Optional[float]:
    x = (x or "").strip()
    if x == "":
        return default
    try:
        return float(x)
    except Exception:
        return default


def safe_date(x: str) -> Optional[date]:
    x = (x or "").strip()
    if x == "":
        return None
    # generator uses YYYY-MM-DD
    try:
        return datetime.strptime(x, "%Y-%m-%d").date()
    except Exception:
        return None


def safe_ts(x: str) -> Optional[datetime]:
    x = (x or "").strip()
    if x == "":
        return None
    # generator uses YYYY-MM-DD HH:MM:SS
    try:
        return datetime.strptime(x, "%Y-%m-%d %H:%M:%S")
    except Exception:
        return None


def stable_hash_diff(*parts: Any) -> str:
    # stable hash across runs/machines (do NOT use python built-in hash())
    s = "|".join("" if p is None else str(p) for p in parts)
    import hashlib
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


# =============================================================================
# Generator (based on your generate_pas_insurance_csv.py design)
# =============================================================================

FIRST_NAMES = ["Aarav","Emily","Rohan","Sophia","Noah","Olivia","Liam","Mia","Ethan","Ava","Isabella","Lucas","Amelia","Arjun","Priya","Mateo","Camila"]
LAST_NAMES  = ["Sharma","Johnson","Patel","Martinez","Lee","Brown","Davis","Garcia","Wilson","Anderson","Thomas","Taylor","Moore","Jackson","White"]
GENDERS = ["M","F","O"]
SEGMENTS = ["INDIVIDUAL","COMMERCIAL","HIGH_NET_WORTH"]
INCOME_BANDS = ["25000-49999","50000-74999","75000-99999","100000-149999","150000-199999","200000-249999"]
CREDIT_RANGES = ["580-620","621-649","650-680","681-699","700-719","720-750","751-779","780-820"]
STATES = ["CA","NY","TX","FL","IL","WA","NJ","MA","GA","AZ"]
CITIES = ["San Francisco","New York","Austin","Miami","Chicago","Seattle","Newark","Boston","Atlanta","Phoenix"]

LOSS_TYPES = ["COLLISION","THEFT","FIRE","WATER","LIABILITY","OTHER"]
CAUSE_BY_LOSS = {
    "COLLISION": ["REAR_END","SIDE_SWIPE","MULTI_VEHICLE"],
    "THEFT": ["VEHICLE_STOLEN","BURGLARY"],
    "FIRE": ["ENGINE_FIRE","ELECTRICAL_FIRE"],
    "WATER": ["PIPE_BURST","FLOODING"],
    "LIABILITY": ["BODILY_INJURY","PROPERTY_DAMAGE"],
    "OTHER": ["VANDALISM","HAIL_DAMAGE"]
}

def rand_bool(p: float) -> bool:
    return random.random() < p

def rand_date(start: date, end: date) -> date:
    delta = (end - start).days
    return start + timedelta(days=random.randint(0, max(delta, 0)))

def fmt_ts(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S")

def make_customer_id(i: int) -> str:
    return f"CUST-2024-{i:06d}"

def make_risk_profile_id(i: int) -> str:
    return f"RP-2024-{i:06d}"

def make_policy_id(i: int) -> str:
    return f"POL-2024-{i:07d}"

def make_claim_id(i: int) -> str:
    return f"CLM-2024-{i:08d}"

def make_phone(valid: bool = True) -> str:
    if not valid:
        return "12345"
    return f"+1-{random.randint(200, 999)}-{random.randint(200, 999)}-{random.randint(1000, 9999)}"

def addr() -> str:
    street = f"{random.randint(10, 9999)} {random.choice(['Main','Oak','Pine','Cedar','Maple'])} St"
    city = random.choice(CITIES)
    state = random.choice(STATES)
    zipc = f"{random.randint(10000, 99999)}"
    country = "US"
    return "|".join([street, city, state, zipc, country])

def generate_customers(path: Path, n: int) -> None:
    # dirty rates approximated from your script
    NULL_RATE = 0.08
    UNDERAGE_RATE = 0.01
    INVALID_PHONE_RATE = 0.03
    MISSING_PAN_RATE = 0.05

    headers = [
        "CUSTOMER_ID","FIRST_NAME","LAST_NAME","DATE_OF_BIRTH","GENDER","EMAIL",
        "PHONE_PRIMARY","PHONE_SECONDARY","MAILING_ADDRESS","RESIDENCE_ADDRESS",
        "CUSTOMER_SEGMENT","OCCUPATION_CODE","ANNUAL_INCOME_BAND","CREDIT_SCORE_RANGE",
        "ACCOUNT_STATUS","DEMOGRAPHICS_KV","COMMUNICATION_PREFS","CREATED_DATE","LAST_MODIFIED_DATE"
    ]
    start_dob = date(1950, 1, 1)
    end_dob = date(2005, 12, 31)

    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=headers)
        w.writeheader()
        for i in range(1, n + 1):
            cid = make_customer_id(i)
            fn = random.choice(FIRST_NAMES)
            ln = random.choice(LAST_NAMES)

            dob = rand_date(start_dob, end_dob)
            if rand_bool(UNDERAGE_RATE):
                dob = rand_date(date.today() - timedelta(days=17*365), date.today() - timedelta(days=1))

            email = f"{fn.lower()}.{ln.lower()}.{i}@example.com"
            if rand_bool(NULL_RATE):
                email = ""  # to trigger reject

            phone_primary = make_phone(valid=not rand_bool(INVALID_PHONE_RATE))
            phone_secondary = make_phone(valid=True) if not rand_bool(0.6) else ""

            demo = {
                "marital_status": random.choice(["S","M","D"]),
                "dependents": str(random.randint(0, 4)),
                "pan_number": "" if rand_bool(MISSING_PAN_RATE) else f"PAN{random.randint(100000,999999)}",
            }
            demographics_kv = ";".join([f"{k}={v}" for k, v in demo.items()])

            prefs = {
                "channels": random.choice(["EMAIL|SMS", "EMAIL", "SMS|CALL", "CALL"]),
                "opt_outs": random.choice(["", "SMS", "EMAIL", "SMS,EMAIL"]),
                "freq": random.choice(["DAILY", "WEEKLY", "MONTHLY"]),
                "lang": random.choice(["EN", "ES"])
            }
            comm_prefs = ";".join([f"{k}={v}" for k, v in prefs.items()])

            created = rand_date(date(2018, 1, 1), date(2024, 12, 31))
            last_mod = datetime.combine(created, datetime.min.time()) + timedelta(days=random.randint(0, 365))
            row = dict(
                CUSTOMER_ID=cid,
                FIRST_NAME=fn,
                LAST_NAME=ln,
                DATE_OF_BIRTH=dob.strftime("%Y-%m-%d"),
                GENDER=random.choice(GENDERS),
                EMAIL=email,
                PHONE_PRIMARY=phone_primary,
                PHONE_SECONDARY=phone_secondary,
                MAILING_ADDRESS=addr(),
                RESIDENCE_ADDRESS=addr(),
                CUSTOMER_SEGMENT=random.choice(SEGMENTS),
                OCCUPATION_CODE=random.choice(["ENG","DOC","LAW","MGR","SAL","STU","RET"]),
                ANNUAL_INCOME_BAND=random.choice(INCOME_BANDS),
                CREDIT_SCORE_RANGE=random.choice(CREDIT_RANGES),
                ACCOUNT_STATUS=random.choice(["ACTIVE","SUSPENDED","CLOSED"]),
                DEMOGRAPHICS_KV=demographics_kv,
                COMMUNICATION_PREFS=comm_prefs,
                CREATED_DATE=created.strftime("%Y-%m-%d"),
                LAST_MODIFIED_DATE=fmt_ts(last_mod),
            )
            w.writerow(row)

def generate_risk_profiles(path: Path, n: int) -> None:
    headers = [
        "RISK_PROFILE_ID","CUSTOMER_ID","RISK_TIER","UNDERWRITING_SCORE",
        "GEOGRAPHIC_RISK_ZONE","GEO_RISK_SCORE","CATASTROPHE_EXPOSURE",
        "TERRITORY_CODE","PRIOR_CLAIMS_COUNT","PRIOR_CLAIMS_AMT",
        "YEARS_DRIVING_EXP","MVR_VIOLATIONS","DUI_FLAG","PROPERTY_AGE_YEARS",
        "CONSTRUCTION_TYPE","PROTECTION_CLASS","RISK_ATTRIBUTES_SER",
        "INSPECTION_RESULTS","EFFECTIVE_DATE","EXPIRATION_DATE","LAST_REVIEW_DATE","REVIEWER_ID"
    ]
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=headers)
        w.writeheader()
        for i in range(1, n + 1):
            cid = make_customer_id(i)
            rp = make_risk_profile_id(i)
            eff = rand_date(date(2020, 1, 1), date(2024, 1, 1))
            exp = eff + timedelta(days=365)
            last_review = eff + timedelta(days=random.randint(0, 330))

            prior_cnt = random.randint(0, 5)
            prior_amt = round(random.random() * 25000, 2)

            risk_attrs = "vehicle{make:Toyota|model:Camry|year:2018};driver{accidents:0|tickets:1}"
            insp = f"INSP-001:{eff.strftime('%Y-%m-%d')}:PASS:roof=Good,plumbing=Ok"

            w.writerow(dict(
                RISK_PROFILE_ID=rp,
                CUSTOMER_ID=cid,
                RISK_TIER=random.choice(["PREFERRED","STANDARD","SUBSTANDARD","DECLINED"]),
                UNDERWRITING_SCORE=str(random.randint(200, 950)),
                GEOGRAPHIC_RISK_ZONE=random.choice(["ZONE_1","ZONE_2","ZONE_3","ZONE_4"]),
                GEO_RISK_SCORE=str(round(random.uniform(1.0, 10.0), 2)),
                CATASTROPHE_EXPOSURE=random.choice(["NONE","WILDFIRE","FLOOD","HURRICANE","EARTHQUAKE"]),
                TERRITORY_CODE=random.choice(["T01","T02","T03","T04"]),
                PRIOR_CLAIMS_COUNT=str(prior_cnt),
                PRIOR_CLAIMS_AMT=str(prior_amt),
                YEARS_DRIVING_EXP=str(random.randint(0, 40)),
                MVR_VIOLATIONS=str(random.randint(0, 6)),
                DUI_FLAG=random.choice(["Y","N"]),
                PROPERTY_AGE_YEARS=str(random.randint(0, 120)),
                CONSTRUCTION_TYPE=random.choice(["FRAME","MASONRY","STEEL"]),
                PROTECTION_CLASS=str(random.randint(1, 10)),
                RISK_ATTRIBUTES_SER=risk_attrs,
                INSPECTION_RESULTS=insp,
                EFFECTIVE_DATE=eff.strftime("%Y-%m-%d"),
                EXPIRATION_DATE=exp.strftime("%Y-%m-%d"),
                LAST_REVIEW_DATE=last_review.strftime("%Y-%m-%d"),
                REVIEWER_ID=random.choice(["UW001","UW002","UW003","UW004"]),
            ))

def generate_policies(path: Path, n: int) -> None:
    ORPHAN_POLICY_RATE = 0.01
    PAST_EXPIRY_RATE = 0.05

    headers = [
        "POLICY_ID","POLICY_NUMBER","CUSTOMER_ID","LINE_OF_BUSINESS","PRODUCT_CODE","PRODUCT_NAME",
        "POLICY_STATUS","LIFECYCLE_EVENT","EFFECTIVE_DATE","EXPIRATION_DATE","ISSUE_DATE",
        "CANCELLATION_DATE","CANCELLATION_REASON","TERM_MONTHS","GROSS_WRITTEN_PREM",
        "NET_PREMIUM","POLICY_TAX","COMMISSION_AMT","COMMISSION_PCT","AGENT_BROKER_ID",
        "UNDERWRITER_ID","PAYMENT_PLAN","BILLING_METHOD","RENEWAL_COUNT","COVERAGE_DETAILS_SER",
        "ENDORSEMENTS_HIST"
    ]
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=headers)
        w.writeheader()
        for i in range(1, n + 1):
            pid = make_policy_id(i)
            pnum = f"PN-{2024}-{i:07d}"
            cid = make_customer_id(i if not rand_bool(ORPHAN_POLICY_RATE) else (n + random.randint(1, 9999)))

            eff = rand_date(date(2020, 1, 1), date(2024, 6, 1))
            exp = eff + timedelta(days=365)
            if rand_bool(PAST_EXPIRY_RATE):
                exp = rand_date(date(2019, 1, 1), date(2020, 1, 1))

            issue = eff - timedelta(days=random.randint(0, 30))
            canc_date = ""
            canc_reason = ""
            status = random.choice(["ACTIVE","CANCELLED","EXPIRED"])
            if status == "CANCELLED":
                cd = eff + timedelta(days=random.randint(1, 250))
                canc_date = cd.strftime("%Y-%m-%d")
                canc_reason = random.choice(["NONPAY","FRAUD","INSURED_REQ","UNDERWRITING"])

            gwp = round(random.uniform(200, 5000), 2)
            tax = round(gwp * 0.08, 2)
            net = round(gwp - tax, 2)
            comm_pct = round(random.uniform(0.02, 0.18), 4)
            comm_amt = round(net * comm_pct, 2)

            cover_ser = "COV001:BI:100000:500:Y;COV002:PD:50000:500:N"
            end_hist = f"{eff.strftime('%Y-%m-%d')}:ISSUE:InitialIssue:{gwp}|{(eff+timedelta(days=60)).strftime('%Y-%m-%d')}:ENDORSE:AddDriver:{round(gwp*0.02,2)}"

            w.writerow(dict(
                POLICY_ID=pid,
                POLICY_NUMBER=pnum,
                CUSTOMER_ID=cid,
                LINE_OF_BUSINESS=random.choice(["AUTO","HOME","UMBRELLA"]),
                PRODUCT_CODE=random.choice(["AUTO_STD","AUTO_PRM","HOME_STD","HOME_PRM"]),
                PRODUCT_NAME=random.choice(["Auto Standard","Auto Premium","Home Standard","Home Premium"]),
                POLICY_STATUS=status,
                LIFECYCLE_EVENT=random.choice(["NEW","RENEWAL","ENDORSEMENT","CANCELLATION"]),
                EFFECTIVE_DATE=eff.strftime("%Y-%m-%d"),
                EXPIRATION_DATE=exp.strftime("%Y-%m-%d"),
                ISSUE_DATE=issue.strftime("%Y-%m-%d"),
                CANCELLATION_DATE=canc_date,
                CANCELLATION_REASON=canc_reason,
                TERM_MONTHS=str(12),
                GROSS_WRITTEN_PREM=str(gwp),
                NET_PREMIUM=str(net),
                POLICY_TAX=str(tax),
                COMMISSION_AMT=str(comm_amt),
                COMMISSION_PCT=str(comm_pct),
                AGENT_BROKER_ID=random.choice(["AG001","AG002","AG003",""]),
                UNDERWRITER_ID=random.choice(["UW001","UW002","UW003",""]),
                PAYMENT_PLAN=random.choice(["ANNUAL","SEMI_ANNUAL","MONTHLY"]),
                BILLING_METHOD=random.choice(["EFT","CARD","CHECK"]),
                RENEWAL_COUNT=str(random.randint(0, 5)),
                COVERAGE_DETAILS_SER=cover_ser,
                ENDORSEMENTS_HIST=end_hist,
            ))

def generate_claims(path: Path, n: int) -> None:
    ORPHAN_CLAIM_POLICY_RATE = 0.01
    NEGATIVE_CLAIM_RATE = 0.01

    headers = [
        "CLAIM_ID","CLAIM_NUMBER","POLICY_ID","CUSTOMER_ID","DATE_OF_LOSS","DATE_REPORTED",
        "DATE_CLOSED","CLAIM_STATUS","LOSS_TYPE","CAUSE_OF_LOSS","CLAIMANT_TYPE","FAULT_PERCENTAGE",
        "LITIGATION_FLAG","SIU_REFERRAL_FLAG","PAID_LOSS_AMT","PAID_EXPENSE_AMT","OUTSTANDING_RESERVE",
        "TOTAL_INCURRED","DEDUCTIBLE_APPLIED","SUBROGATION_AMT","CLAIM_PAYMENTS_SER","VEHICLE_PROPERTY_SER",
        "ADJUSTER_ID","COVERAGE_CODE_APPLIED"
    ]
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=headers)
        w.writeheader()
        for i in range(1, n + 1):
            clm = make_claim_id(i)
            cnum = f"CN-{2024}-{i:08d}"
            pid = make_policy_id(i if not rand_bool(ORPHAN_CLAIM_POLICY_RATE) else (n + random.randint(1, 9999)))
            cid = make_customer_id(min(i, n))

            dol = rand_date(date(2020, 1, 1), date(2024, 6, 1))
            rep = dol + timedelta(days=random.randint(0, 30))
            closed = ""
            status = random.choice(["OPEN","CLOSED","REOPENED"])
            if status == "CLOSED":
                closed = (rep + timedelta(days=random.randint(10, 200))).strftime("%Y-%m-%d")

            loss_type = random.choice(LOSS_TYPES)
            cause = random.choice(CAUSE_BY_LOSS[loss_type])

            paid_loss = round(random.uniform(0, 20000), 2)
            if rand_bool(NEGATIVE_CLAIM_RATE):
                paid_loss = -paid_loss

            paid_exp = round(random.uniform(0, 2000), 2)
            out_res = round(random.uniform(0, 10000), 2)
            total_inc = round(max(0.0, paid_loss) + paid_exp + out_res, 2)
            ded = round(random.uniform(0, 2000), 2)
            sub = round(random.uniform(0, 5000), 2)

            payments = f"PMT001:{rep.strftime('%Y-%m-%d')}:LOSS:{max(0.0, paid_loss)}:EFT:PAID"
            veh = "vin=VIN123;year=2019;mileage=45000;damage_area=FRONT|LEFT"

            w.writerow(dict(
                CLAIM_ID=clm,
                CLAIM_NUMBER=cnum,
                POLICY_ID=pid,
                CUSTOMER_ID=cid,
                DATE_OF_LOSS=dol.strftime("%Y-%m-%d"),
                DATE_REPORTED=rep.strftime("%Y-%m-%d"),
                DATE_CLOSED=closed,
                CLAIM_STATUS=status,
                LOSS_TYPE=loss_type,
                CAUSE_OF_LOSS=cause,
                CLAIMANT_TYPE=random.choice(["INSURED","THIRD_PARTY"]),
                FAULT_PERCENTAGE=str(random.choice([0, 25, 50, 75, 100])),
                LITIGATION_FLAG=random.choice(["Y","N"]),
                SIU_REFERRAL_FLAG=random.choice(["Y","N"]),
                PAID_LOSS_AMT=str(paid_loss),
                PAID_EXPENSE_AMT=str(paid_exp),
                OUTSTANDING_RESERVE=str(out_res),
                TOTAL_INCURRED=str(total_inc),
                DEDUCTIBLE_APPLIED=str(ded),
                SUBROGATION_AMT=str(sub),
                CLAIM_PAYMENTS_SER=payments,
                VEHICLE_PROPERTY_SER=veh,
                ADJUSTER_ID=random.choice(["ADJ001","ADJ002","ADJ003"]),
                COVERAGE_CODE_APPLIED=random.choice(["BI","PD","COMP","COLL"]),
            ))

def cmd_generate(cfg: PipelineConfig, logger: logging.Logger) -> None:
    random.seed(cfg.seed)
    cfg.out_dir.mkdir(parents=True, exist_ok=True)
    logger.info("Generating source CSVs into %s", str(cfg.out_dir))

    generate_customers(cfg.out_dir / cfg.customers_csv, cfg.n_per_file)
    generate_risk_profiles(cfg.out_dir / cfg.risk_csv, cfg.n_per_file)
    generate_policies(cfg.out_dir / cfg.policies_csv, cfg.n_per_file)
    generate_claims(cfg.out_dir / cfg.claims_csv, cfg.n_per_file)

    logger.info("Generation complete.")


# =============================================================================
# Loader (SCD2 + DQ rules + stage/copy)
# =============================================================================

PHONE_RE = re.compile(r"^\+1-\d{3}-\d{3}-\d{4}$")

def parse_kv_semicolon(s: str) -> Dict[str, str]:
    out: Dict[str, str] = {}
    s = (s or "").strip()
    if not s:
        return out
    for part in s.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out

def parse_comm_prefs(s: str) -> Dict[str, Any]:
    kv = parse_kv_semicolon(s)
    channels = (kv.get("channels", "") or "").split("|") if kv.get("channels") else []
    opt_outs = (kv.get("opt_outs", "") or "").split(",") if kv.get("opt_outs") else []
    return {"channels": [c for c in channels if c], "opt_outs": [o for o in opt_outs if o], "freq": kv.get("freq"), "lang": kv.get("lang")}

def parse_address_pipe(s: str) -> Dict[str, Optional[str]]:
    parts = (s or "").split("|")
    parts = [p.strip() for p in parts]
    while len(parts) < 5:
        parts.append("")
    return {
        "street": parts[0] or None,
        "city": parts[1] or None,
        "state": parts[2] or None,
        "zip": parts[3] or None,
        "country": parts[4] or None,
    }

def parse_claim_payments(s: str) -> Dict[str, Any]:
    # "PMT001:date:type:amount:method:status|PMT002:..."
    items = []
    total_paid = 0.0
    s = (s or "").strip()
    if not s:
        return {"payments": [], "total_paid": 0.0}
    for token in s.split("|"):
        parts = token.split(":")
        if len(parts) < 6:
            continue
        amt = safe_float(parts[3], 0.0) or 0.0
        total_paid += amt
        items.append({"payment_id": parts[0], "date": parts[1], "type": parts[2], "amount": amt, "method": parts[4], "status": parts[5]})
    return {"payments": items, "total_paid": round(total_paid, 2)}

def parse_vehicle_property(s: str) -> Dict[str, Any]:
    kv = parse_kv_semicolon(s.replace("|", "§"))  # keep damage_area split
    # revert for damage_area
    if "damage_area" in kv:
        kv["damage_area"] = kv["damage_area"].replace("§", "|")
    out: Dict[str, Any] = {}
    for k, v in kv.items():
        if k in ("year", "mileage"):
            out[k] = safe_int(v)
        elif k == "damage_area":
            out[k] = [p for p in (v or "").split("|") if p]
        else:
            out[k] = v
    return out

def parse_coverage_details(s: str) -> Dict[str, Any]:
    # "COV001:BI:limit:ded:Y;COV002:PD:..."
    covs = []
    s = (s or "").strip()
    if not s:
        return {"coverages": []}
    for tok in s.split(";"):
        parts = tok.split(":")
        if len(parts) < 5:
            continue
        covs.append({"cov_id": parts[0], "code": parts[1], "limit": parts[2], "deductible": parts[3], "required": parts[4]})
    return {"coverages": covs}

def parse_endorsements(s: str) -> Dict[str, Any]:
    # "date:action:detail:premium|date:..."
    items = []
    s = (s or "").strip()
    if not s:
        return {"endorsements": []}
    for tok in s.split("|"):
        parts = tok.split(":")
        if len(parts) < 4:
            continue
        items.append({"date": parts[0], "action": parts[1], "detail": parts[2], "premium_delta": safe_float(parts[3])})
    return {"endorsements": items}

def parse_risk_attrs(s: str) -> Dict[str, Any]:
    # "vehicle{a:b|c:d};driver{...}"
    s = (s or "").strip()
    if not s:
        return {}
    out: Dict[str, Any] = {}
    for group in s.split(";"):
        m = re.match(r"(\w+)\{(.+)\}$", group.strip())
        if not m:
            continue
        name = m.group(1)
        body = m.group(2)
        kvs = {}
        for kvp in body.split("|"):
            if ":" in kvp:
                k, v = kvp.split(":", 1)
                kvs[k.strip()] = v.strip()
        out[name] = kvs
    return out

def parse_inspections(s: str) -> Dict[str, Any]:
    # "INSP-001:date:result:roof=Good,plumbing=Ok;INSP-002:..."
    s = (s or "").strip()
    if not s:
        return {"inspections": []}
    inspections = []
    for tok in s.split(";"):
        parts = tok.split(":")
        if len(parts) < 4:
            continue
        details = {}
        for d in parts[3].split(","):
            if "=" in d:
                k, v = d.split("=", 1)
                details[k.strip()] = v.strip()
        inspections.append({"inspection_id": parts[0], "date": parts[1], "result": parts[2], "details": details})
    return {"inspections": inspections}

def connect_snowflake(sf: SnowflakeConfig):
    if snowflake is None and "snowflake.connector" not in sys.modules:
        raise RuntimeError(f"snowflake-connector-python not available: {_snowflake_import_error}")
    ctx = snowflake.connector.connect(
        account=sf.account,
        user=sf.user,
        password=sf.password,
        warehouse=sf.warehouse,
        database=sf.database,
        schema=sf.schema,
        role=sf.role,
        autocommit=True,
    )
    if sf.query_tag:
        with ctx.cursor() as cur:
            cur.execute(f"ALTER SESSION SET QUERY_TAG = %s", (sf.query_tag,))
    return ctx

def exec_sql(cur, sql: str, params: Optional[Tuple[Any, ...]] = None) -> None:
    if params:
        cur.execute(sql, params)
    else:
        cur.execute(sql)

def ensure_stage_and_format(cur, cfg: PipelineConfig) -> None:
    exec_sql(cur, f"CREATE FILE FORMAT IF NOT EXISTS {cfg.file_format_name} TYPE=CSV FIELD_DELIMITER=',' SKIP_HEADER=1 NULL_IF=('') EMPTY_FIELD_AS_NULL=TRUE")
    exec_sql(cur, f"CREATE STAGE IF NOT EXISTS {cfg.stage_name} FILE_FORMAT={cfg.file_format_name}")

def put_file(cur, local_path: Path, stage_name: str) -> None:
    # PUT requires local file URI; auto_compress disabled so COPY uses raw CSV
    cmd = f"PUT file://{local_path.as_posix()} @{stage_name} AUTO_COMPRESS=FALSE OVERWRITE=TRUE"
    exec_sql(cur, cmd)

def apply_ddl(cur, ddl_file: Path) -> None:
    text = ddl_file.read_text(encoding="utf-8")
    # naive split; should work for typical Snowflake DDL separated by semicolons
    statements = [s.strip() for s in text.split(";") if s.strip()]
    for stmt in statements:
        exec_sql(cur, stmt)

def load_csv_rows(path: Path) -> Iterable[Dict[str, str]]:
    with path.open("r", newline="", encoding="utf-8") as f:
        r = csv.DictReader(f)
        for row in r:
            yield {k: (v if v is not None else "") for k, v in row.items()}

@dataclass
class Reject:
    reason: str
    row: Dict[str, str]

def write_rejects(path: Path, rejects: List[Reject]) -> None:
    if not rejects:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    # union of keys
    keys = set()
    for r in rejects:
        keys.update(r.row.keys())
    fieldnames = ["REJECT_REASON"] + sorted(keys)
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames)
        w.writeheader()
        for rej in rejects:
            out = {"REJECT_REASON": rej.reason}
            out.update(rej.row)
            w.writerow(out)

def create_temp_table_like(cur, tmp_name: str, target_table: str) -> None:
    exec_sql(cur, f"CREATE OR REPLACE TEMP TABLE {tmp_name} LIKE {target_table}")

def copy_into_temp(cur, tmp_name: str, stage_name: str, filename: str, columns: List[str]) -> None:
    col_list = ", ".join(columns)
    exec_sql(
        cur,
        f"""
        COPY INTO {tmp_name} ({col_list})
        FROM @{stage_name}/{filename}
        FILE_FORMAT=(FORMAT_NAME={stage_name.replace(cfg.stage_name, cfg.file_format_name) if False else cfg.file_format_name})
        ON_ERROR='CONTINUE'
        """.strip(),
    )

def scd2_merge_dimension(cur, target: str, tmp: str, business_key: str) -> None:
    # Close out changed current rows
    exec_sql(
        cur,
        f"""
        UPDATE {target} t
        SET IS_CURRENT_FLAG='N',
            EFFECTIVE_TO_DT = (SELECT MAX(EFFECTIVE_FROM_DT) FROM {tmp})
        FROM {tmp} s
        WHERE t.{business_key} = s.{business_key}
          AND t.IS_CURRENT_FLAG='Y'
          AND NVL(t.HASH_DIFF,'') <> NVL(s.HASH_DIFF,'')
        """.strip(),
    )
    # Insert new rows for new keys or changed rows
    exec_sql(
        cur,
        f"""
        INSERT INTO {target}
        SELECT s.* FROM {tmp} s
        LEFT JOIN {target} t
          ON t.{business_key}=s.{business_key} AND t.IS_CURRENT_FLAG='Y'
        WHERE t.{business_key} IS NULL
           OR NVL(t.HASH_DIFF,'') <> NVL(s.HASH_DIFF,'')
        """.strip(),
    )

def cmd_load(cfg: PipelineConfig, sf: SnowflakeConfig, logger: logging.Logger, apply_target_ddl: bool = False) -> None:
    run_ts = utc_now_ts()
    run_id = run_ts.strftime("%Y%m%d_%H%M%S")
    run_dir = Path("./out") / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    log_reject_dir = run_dir / "rejects"

    src_dir = cfg.out_dir
    customers_path = src_dir / cfg.customers_csv
    risk_path = src_dir / cfg.risk_csv
    policies_path = src_dir / cfg.policies_csv
    claims_path = src_dir / cfg.claims_csv

    for p in [customers_path, risk_path, policies_path, claims_path]:
        if not p.exists():
            raise RuntimeError(f"Missing source file: {p}")

    logger.info("Connecting to Snowflake...")
    ctx = connect_snowflake(sf)
    try:
        with ctx.cursor() as cur:
            ensure_stage_and_format(cur, cfg)
            if apply_target_ddl:
                logger.info("Applying DDL from %s", str(cfg.ddl_file))
                apply_ddl(cur, cfg.ddl_file)

            # ---------- Transform locally into clean staging CSVs ----------
            logger.info("Transforming source CSVs -> staged CSVs (clean + derived fields)...")

            staged_customers = run_dir / "stg_customers.csv"
            staged_risk = run_dir / "stg_risk.csv"
            staged_policies = run_dir / "stg_policies.csv"
            staged_claims = run_dir / "stg_claims.csv"

            rej_customers: List[Reject] = []
            rej_claims: List[Reject] = []

            # DIM_CUSTOMERS staged columns must match target table columns (excluding sequences handled in target DDL by default).
            # Here we assume target has defaults for surrogate keys or you have sequences; if not, keep key nullable or add in DDL.
            customers_cols = [
                "CUSTOMER_ID","CUSTOMER_NUMBER","FIRST_NAME","LAST_NAME","FULL_NAME","DATE_OF_BIRTH","GENDER",
                "AGE_AT_LOAD","EMAIL_PRIMARY","PHONE_PRIMARY","PHONE_SECONDARY",
                "MAIL_STREET_ADDRESS","MAIL_CITY","MAIL_STATE","MAIL_ZIP_CODE","MAIL_COUNTRY",
                "RESIDENCE_STREET_ADDRESS","RESIDENCE_CITY","RESIDENCE_STATE","RESIDENCE_ZIP_CODE",
                "CUSTOMER_SEGMENT","OCCUPATION_CODE","ANNUAL_INCOME_BAND","CREDIT_SCORE_RANGE","ACCOUNT_STATUS",
                "CUSTOMER_DEMOGRAPHICS_JSON","COMMUNICATION_PREFS_JSON","RISK_PROFILE_KEY",
                "CUSTOMER_SINCE_DATE","LAST_ACTIVITY_DATE",
                "RECORD_SOURCE","HASH_DIFF","IS_CURRENT_FLAG","EFFECTIVE_FROM_DT","EFFECTIVE_TO_DT"
            ]
            with staged_customers.open("w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=customers_cols)
                w.writeheader()
                for row in load_csv_rows(customers_path):
                    dob = safe_date(row.get("DATE_OF_BIRTH",""))
                    email = (row.get("EMAIL","") or "").strip()
                    phone = (row.get("PHONE_PRIMARY","") or "").strip()

                    # DQ rules (from earlier mapping)
                    if dob is None:
                        rej_customers.append(Reject("INVALID_DOB", row)); continue
                    age = int((date.today() - dob).days / 365.25)
                    if age < 18:
                        rej_customers.append(Reject("UNDERAGE", row)); continue
                    if email == "":
                        rej_customers.append(Reject("MISSING_EMAIL", row)); continue
                    if not PHONE_RE.match(phone):
                        rej_customers.append(Reject("INVALID_PHONE_PRIMARY", row)); continue

                    demo = parse_kv_semicolon(row.get("DEMOGRAPHICS_KV",""))
                    if not demo.get("pan_number"):
                        rej_customers.append(Reject("MISSING_PAN_NUMBER", row)); continue

                    mail = parse_address_pipe(row.get("MAILING_ADDRESS",""))
                    res = parse_address_pipe(row.get("RESIDENCE_ADDRESS",""))

                    comm = parse_comm_prefs(row.get("COMMUNICATION_PREFS",""))
                    created = safe_date(row.get("CREATED_DATE",""))
                    last_mod_ts = safe_ts(row.get("LAST_MODIFIED_DATE",""))

                    out = {
                        "CUSTOMER_ID": row.get("CUSTOMER_ID",""),
                        "CUSTOMER_NUMBER": None,
                        "FIRST_NAME": row.get("FIRST_NAME",""),
                        "LAST_NAME": row.get("LAST_NAME",""),
                        "FULL_NAME": f"{row.get('FIRST_NAME','')} {row.get('LAST_NAME','')}".strip(),
                        "DATE_OF_BIRTH": dob.isoformat(),
                        "GENDER": row.get("GENDER",""),
                        "AGE_AT_LOAD": age,
                        "EMAIL_PRIMARY": email,
                        "PHONE_PRIMARY": phone,
                        "PHONE_SECONDARY": (row.get("PHONE_SECONDARY","") or "").strip() or None,
                        "MAIL_STREET_ADDRESS": mail["street"],
                        "MAIL_CITY": mail["city"],
                        "MAIL_STATE": mail["state"],
                        "MAIL_ZIP_CODE": mail["zip"],
                        "MAIL_COUNTRY": mail["country"],
                        "RESIDENCE_STREET_ADDRESS": res["street"],
                        "RESIDENCE_CITY": res["city"],
                        "RESIDENCE_STATE": res["state"],
                        "RESIDENCE_ZIP_CODE": res["zip"],
                        "CUSTOMER_SEGMENT": row.get("CUSTOMER_SEGMENT",""),
                        "OCCUPATION_CODE": row.get("OCCUPATION_CODE",""),
                        "ANNUAL_INCOME_BAND": row.get("ANNUAL_INCOME_BAND",""),
                        "CREDIT_SCORE_RANGE": row.get("CREDIT_SCORE_RANGE",""),
                        "ACCOUNT_STATUS": row.get("ACCOUNT_STATUS",""),
                        "CUSTOMER_DEMOGRAPHICS_JSON": json.dumps(demo),
                        "COMMUNICATION_PREFS_JSON": json.dumps(comm),
                        "RISK_PROFILE_KEY": None,  # set later via join in Snowflake or separate update
                        "CUSTOMER_SINCE_DATE": created.isoformat() if created else None,
                        "LAST_ACTIVITY_DATE": last_mod_ts.strftime("%Y-%m-%d %H:%M:%S") if last_mod_ts else None,
                        "RECORD_SOURCE": "PAS_CUSTOMERS",
                        "IS_CURRENT_FLAG": "Y",
                        "EFFECTIVE_FROM_DT": run_ts.strftime("%Y-%m-%d %H:%M:%S"),
                        "EFFECTIVE_TO_DT": "9999-12-31",
                    }
                    out["HASH_DIFF"] = stable_hash_diff(
                        out["CUSTOMER_ID"], out["FIRST_NAME"], out["LAST_NAME"], out["DATE_OF_BIRTH"], out["EMAIL_PRIMARY"],
                        out["PHONE_PRIMARY"], out["CUSTOMER_SEGMENT"], out["ACCOUNT_STATUS"], out["CUSTOMER_DEMOGRAPHICS_JSON"]
                    )
                    w.writerow(out)

            write_rejects(log_reject_dir / "customers_rejects.csv", rej_customers)

            # DIM_RISK_FACTORS stage
            risk_cols = [
                "RISK_PROFILE_ID","CUSTOMER_ID","RISK_TIER","UNDERWRITING_SCORE",
                "GEOGRAPHIC_RISK_ZONE","GEO_RISK_SCORE","CATASTROPHE_EXPOSURE_TYPE",
                "TERRITORY_CODE","PRIOR_CLAIMS_3YR_COUNT","PRIOR_CLAIMS_5YR_COUNT",
                "PRIOR_CLAIMS_TOTAL_AMT","LOSS_FREE_YEARS","YEARS_DRIVING_EXPERIENCE",
                "MVR_VIOLATION_COUNT","DUI_FLAG","AT_FAULT_ACCIDENT_COUNT","PROPERTY_AGE_YEARS",
                "CONSTRUCTION_TYPE","PROTECTION_CLASS","ROOF_CONDITION",
                "RISK_ATTRIBUTES_JSON","INSPECTION_RESULTS_JSON",
                "PROFILE_EFFECTIVE_DATE","PROFILE_EXPIRATION_DATE","LAST_REVIEW_DATE","REVIEWER_ID",
                "UNDERWRITING_DECISION",
                "RECORD_SOURCE","HASH_DIFF","IS_CURRENT_FLAG","EFFECTIVE_FROM_DT","EFFECTIVE_TO_DT"
            ]
            with staged_risk.open("w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=risk_cols)
                w.writeheader()
                for row in load_csv_rows(risk_path):
                    prior_cnt = safe_int(row.get("PRIOR_CLAIMS_COUNT",""), 0) or 0
                    geo_score = safe_float(row.get("GEO_RISK_SCORE",""), None)
                    mvr = safe_int(row.get("MVR_VIOLATIONS",""), 0) or 0
                    dui = (row.get("DUI_FLAG","") or "").strip()

                    # underwriting decision (same spirit as earlier mapping)
                    tier = (row.get("RISK_TIER","") or "").strip()
                    score = safe_int(row.get("UNDERWRITING_SCORE",""), 0) or 0
                    insp = parse_inspections(row.get("INSPECTION_RESULTS",""))
                    insp_json = json.dumps(insp)

                    uw_decision = "APPROVE"
                    if tier == "DECLINED" or score < 300 or (dui == "Y" and mvr >= 3):
                        uw_decision = "DECLINE"
                    elif tier == "SUBSTANDARD" or (geo_score is not None and geo_score >= 7.5) or prior_cnt >= 3:
                        uw_decision = "REFER"
                    elif "CONDITIONAL" in insp_json.upper():
                        uw_decision = "CONDITIONAL"

                    out = {
                        "RISK_PROFILE_ID": row.get("RISK_PROFILE_ID",""),
                        "CUSTOMER_ID": row.get("CUSTOMER_ID",""),
                        "RISK_TIER": tier,
                        "UNDERWRITING_SCORE": score,
                        "GEOGRAPHIC_RISK_ZONE": row.get("GEOGRAPHIC_RISK_ZONE",""),
                        "GEO_RISK_SCORE": geo_score,
                        "CATASTROPHE_EXPOSURE_TYPE": row.get("CATASTROPHE_EXPOSURE",""),
                        "TERRITORY_CODE": row.get("TERRITORY_CODE",""),
                        "PRIOR_CLAIMS_3YR_COUNT": max(0, min(prior_cnt, int(round(prior_cnt * 0.7)))),
                        "PRIOR_CLAIMS_5YR_COUNT": prior_cnt,
                        "PRIOR_CLAIMS_TOTAL_AMT": safe_float(row.get("PRIOR_CLAIMS_AMT",""), 0.0) or 0.0,
                        "LOSS_FREE_YEARS": max(0, 5 - prior_cnt),
                        "YEARS_DRIVING_EXPERIENCE": safe_int(row.get("YEARS_DRIVING_EXP",""), None),
                        "MVR_VIOLATION_COUNT": mvr,
                        "DUI_FLAG": dui,
                        "AT_FAULT_ACCIDENT_COUNT": 0,
                        "PROPERTY_AGE_YEARS": safe_int(row.get("PROPERTY_AGE_YEARS",""), None),
                        "CONSTRUCTION_TYPE": row.get("CONSTRUCTION_TYPE",""),
                        "PROTECTION_CLASS": safe_int(row.get("PROTECTION_CLASS",""), None),
                        "ROOF_CONDITION": None,
                        "RISK_ATTRIBUTES_JSON": json.dumps(parse_risk_attrs(row.get("RISK_ATTRIBUTES_SER",""))),
                        "INSPECTION_RESULTS_JSON": insp_json,
                        "PROFILE_EFFECTIVE_DATE": (safe_date(row.get("EFFECTIVE_DATE","")) or date(1900,1,1)).isoformat(),
                        "PROFILE_EXPIRATION_DATE": (safe_date(row.get("EXPIRATION_DATE","")) or date(1900,1,1)).isoformat(),
                        "LAST_REVIEW_DATE": (safe_date(row.get("LAST_REVIEW_DATE","")) or date(1900,1,1)).isoformat(),
                        "REVIEWER_ID": row.get("REVIEWER_ID",""),
                        "UNDERWRITING_DECISION": uw_decision,
                        "RECORD_SOURCE": "PAS_RISK_PROFILES",
                        "IS_CURRENT_FLAG": "Y",
                        "EFFECTIVE_FROM_DT": run_ts.strftime("%Y-%m-%d %H:%M:%S"),
                        "EFFECTIVE_TO_DT": "9999-12-31",
                    }
                    out["HASH_DIFF"] = stable_hash_diff(out["RISK_PROFILE_ID"], out["RISK_TIER"], out["UNDERWRITING_SCORE"], out["GEO_RISK_SCORE"], out["PRIOR_CLAIMS_5YR_COUNT"], out["DUI_FLAG"])
                    w.writerow(out)

            # DIM_POLICIES stage
            policies_cols = [
                "POLICY_ID","POLICY_NUMBER","CUSTOMER_ID","LINE_OF_BUSINESS","PRODUCT_CODE","PRODUCT_NAME",
                "POLICY_STATUS","LIFECYCLE_EVENT","EFFECTIVE_DATE","EXPIRATION_DATE","ISSUE_DATE",
                "CANCELLATION_DATE","CANCELLATION_REASON_CODE","TERM_MONTHS",
                "GROSS_WRITTEN_PREMIUM","NET_PREMIUM","POLICY_TAX_AMT","COMMISSION_AMT","COMMISSION_RATE_PCT",
                "AGENT_BROKER_ID","UNDERWRITER_ID","PAYMENT_PLAN","BILLING_METHOD","RENEWAL_COUNT",
                "NESTED_COVERAGE_DETAILS","ENDORSEMENT_HISTORY_JSON",
                "RECORD_SOURCE","HASH_DIFF","IS_CURRENT_FLAG","EFFECTIVE_FROM_DT","EFFECTIVE_TO_DT"
            ]
            with staged_policies.open("w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=policies_cols)
                w.writeheader()
                for row in load_csv_rows(policies_path):
                    eff = safe_date(row.get("EFFECTIVE_DATE",""))
                    exp = safe_date(row.get("EXPIRATION_DATE",""))
                    iss = safe_date(row.get("ISSUE_DATE",""))
                    canc = safe_date(row.get("CANCELLATION_DATE",""))

                    out = {
                        "POLICY_ID": row.get("POLICY_ID",""),
                        "POLICY_NUMBER": row.get("POLICY_NUMBER",""),
                        "CUSTOMER_ID": row.get("CUSTOMER_ID",""),
                        "LINE_OF_BUSINESS": row.get("LINE_OF_BUSINESS",""),
                        "PRODUCT_CODE": row.get("PRODUCT_CODE",""),
                        "PRODUCT_NAME": row.get("PRODUCT_NAME",""),
                        "POLICY_STATUS": row.get("POLICY_STATUS",""),
                        "LIFECYCLE_EVENT": row.get("LIFECYCLE_EVENT",""),
                        "EFFECTIVE_DATE": eff.isoformat() if eff else None,
                        "EXPIRATION_DATE": exp.isoformat() if exp else None,
                        "ISSUE_DATE": iss.isoformat() if iss else None,
                        "CANCELLATION_DATE": canc.isoformat() if canc else None,
                        "CANCELLATION_REASON_CODE": row.get("CANCELLATION_REASON","") or None,
                        "TERM_MONTHS": safe_int(row.get("TERM_MONTHS",""), None),
                        "GROSS_WRITTEN_PREMIUM": safe_float(row.get("GROSS_WRITTEN_PREM",""), None),
                        "NET_PREMIUM": safe_float(row.get("NET_PREMIUM",""), None),
                        "POLICY_TAX_AMT": safe_float(row.get("POLICY_TAX",""), None),
                        "COMMISSION_AMT": safe_float(row.get("COMMISSION_AMT",""), None),
                        "COMMISSION_RATE_PCT": safe_float(row.get("COMMISSION_PCT",""), None),
                        "AGENT_BROKER_ID": row.get("AGENT_BROKER_ID","") or None,
                        "UNDERWRITER_ID": row.get("UNDERWRITER_ID","") or None,
                        "PAYMENT_PLAN": row.get("PAYMENT_PLAN",""),
                        "BILLING_METHOD": row.get("BILLING_METHOD",""),
                        "RENEWAL_COUNT": safe_int(row.get("RENEWAL_COUNT",""), 0) or 0,
                        "NESTED_COVERAGE_DETAILS": json.dumps(parse_coverage_details(row.get("COVERAGE_DETAILS_SER",""))),
                        "ENDORSEMENT_HISTORY_JSON": json.dumps(parse_endorsements(row.get("ENDORSEMENTS_HIST",""))),
                        "RECORD_SOURCE": "PAS_POLICIES",
                        "IS_CURRENT_FLAG": "Y",
                        "EFFECTIVE_FROM_DT": run_ts.strftime("%Y-%m-%d %H:%M:%S"),
                        "EFFECTIVE_TO_DT": "9999-12-31",
                    }
                    out["HASH_DIFF"] = stable_hash_diff(out["POLICY_ID"], out["POLICY_STATUS"], out["EFFECTIVE_DATE"], out["EXPIRATION_DATE"], out["NET_PREMIUM"], out["NESTED_COVERAGE_DETAILS"])
                    w.writerow(out)

            # FACT_POLICY_TRANSACTIONS stage (claims)
            claims_cols = [
                "TRANSACTION_ID","CLAIM_ID","CLAIM_NUMBER","POLICY_ID","CUSTOMER_ID",
                "TRANSACTION_TYPE","TRANSACTION_DATE","ACCOUNTING_PERIOD","FISCAL_QUARTER",
                "DATE_OF_LOSS","DATE_REPORTED","DATE_CLOSED",
                "CLAIM_STATUS","LOSS_TYPE","CAUSE_OF_LOSS_CODE","CLAIMANT_TYPE","FAULT_PERCENTAGE",
                "LITIGATION_FLAG","SIU_REFERRAL_FLAG",
                "PAID_LOSS_AMT","PAID_EXPENSE_AMT","OUTSTANDING_RESERVE_AMT","TOTAL_INCURRED_AMT",
                "DEDUCTIBLE_APPLIED_AMT","SUBROGATION_RECOVERY_AMT","NET_LOSS_AMT",
                "CLAIM_PAYMENTS_JSON","VEHICLE_PROPERTY_JSON","ADJUSTER_ID","COVERAGE_CODE_APPLIED",
                "RECORD_SOURCE","HASH_DIFF","IS_CURRENT_FLAG","EFFECTIVE_FROM_DT","EFFECTIVE_TO_DT"
            ]
            with staged_claims.open("w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=claims_cols)
                w.writeheader()
                for row in load_csv_rows(claims_path):
                    paid_loss = safe_float(row.get("PAID_LOSS_AMT",""), None)
                    if paid_loss is None:
                        rej_claims.append(Reject("INVALID_PAID_LOSS_AMT", row)); continue
                    if paid_loss < 0:
                        rej_claims.append(Reject("NEGATIVE_PAID_LOSS_AMT", row)); continue

                    rep = safe_date(row.get("DATE_REPORTED",""))
                    if not rep:
                        rej_claims.append(Reject("INVALID_DATE_REPORTED", row)); continue
                    month = rep.month
                    q = (month - 1) // 3 + 1

                    total_inc = safe_float(row.get("TOTAL_INCURRED",""), 0.0) or 0.0
                    sub = safe_float(row.get("SUBROGATION_AMT",""), 0.0) or 0.0

                    payments = parse_claim_payments(row.get("CLAIM_PAYMENTS_SER",""))
                    veh = parse_vehicle_property(row.get("VEHICLE_PROPERTY_SER",""))

                    out = {
                        "TRANSACTION_ID": row.get("CLAIM_ID",""),
                        "CLAIM_ID": row.get("CLAIM_ID",""),
                        "CLAIM_NUMBER": row.get("CLAIM_NUMBER",""),
                        "POLICY_ID": row.get("POLICY_ID",""),
                        "CUSTOMER_ID": row.get("CUSTOMER_ID",""),
                        "TRANSACTION_TYPE": "CLAIM_PAYMENT",
                        "TRANSACTION_DATE": rep.isoformat(),
                        "ACCOUNTING_PERIOD": f"{rep.year:04d}-{rep.month:02d}",
                        "FISCAL_QUARTER": f"{rep.year:04d}-Q{q}",
                        "DATE_OF_LOSS": (safe_date(row.get("DATE_OF_LOSS","")) or rep).isoformat(),
                        "DATE_REPORTED": rep.isoformat(),
                        "DATE_CLOSED": (safe_date(row.get("DATE_CLOSED","")) or None),
                        "CLAIM_STATUS": row.get("CLAIM_STATUS",""),
                        "LOSS_TYPE": row.get("LOSS_TYPE",""),
                        "CAUSE_OF_LOSS_CODE": row.get("CAUSE_OF_LOSS",""),
                        "CLAIMANT_TYPE": row.get("CLAIMANT_TYPE",""),
                        "FAULT_PERCENTAGE": safe_int(row.get("FAULT_PERCENTAGE",""), 0) or 0,
                        "LITIGATION_FLAG": row.get("LITIGATION_FLAG",""),
                        "SIU_REFERRAL_FLAG": row.get("SIU_REFERRAL_FLAG",""),
                        "PAID_LOSS_AMT": paid_loss,
                        "PAID_EXPENSE_AMT": safe_float(row.get("PAID_EXPENSE_AMT",""), 0.0) or 0.0,
                        "OUTSTANDING_RESERVE_AMT": safe_float(row.get("OUTSTANDING_RESERVE",""), 0.0) or 0.0,
                        "TOTAL_INCURRED_AMT": total_inc,
                        "DEDUCTIBLE_APPLIED_AMT": safe_float(row.get("DEDUCTIBLE_APPLIED",""), 0.0) or 0.0,
                        "SUBROGATION_RECOVERY_AMT": sub,
                        "NET_LOSS_AMT": round(total_inc - sub, 2),
                        "CLAIM_PAYMENTS_JSON": json.dumps(payments),
                        "VEHICLE_PROPERTY_JSON": json.dumps(veh),
                        "ADJUSTER_ID": row.get("ADJUSTER_ID",""),
                        "COVERAGE_CODE_APPLIED": row.get("COVERAGE_CODE_APPLIED",""),
                        "RECORD_SOURCE": "PAS_CLAIMS",
                        "IS_CURRENT_FLAG": "Y",
                        "EFFECTIVE_FROM_DT": run_ts.strftime("%Y-%m-%d %H:%M:%S"),
                        "EFFECTIVE_TO_DT": "9999-12-31",
                    }
                    out["HASH_DIFF"] = stable_hash_diff(out["CLAIM_ID"], out["POLICY_ID"], out["CUSTOMER_ID"], out["DATE_REPORTED"], out["PAID_LOSS_AMT"], out["TOTAL_INCURRED_AMT"])
                    w.writerow(out)

            write_rejects(log_reject_dir / "claims_rejects.csv", rej_claims)

            # ---------- PUT staged files to Snowflake stage ----------
            logger.info("Uploading staged CSVs to Snowflake stage @%s ...", cfg.stage_name)
            put_file(cur, staged_customers, cfg.stage_name)
            put_file(cur, staged_risk, cfg.stage_name)
            put_file(cur, staged_policies, cfg.stage_name)
            put_file(cur, staged_claims, cfg.stage_name)

            # ---------- COPY into temp tables then SCD2 MERGE ----------
            logger.info("Loading DIM_RISK_FACTORS (SCD2)...")
            tmp_risk = "TMP_DIM_RISK_FACTORS"
            create_temp_table_like(cur, tmp_risk, cfg.dim_risk)
            exec_sql(cur, f"COPY INTO {tmp_risk} FROM @{cfg.stage_name}/{staged_risk.name} FILE_FORMAT=(FORMAT_NAME={cfg.file_format_name})")
            scd2_merge_dimension(cur, cfg.dim_risk, tmp_risk, "RISK_PROFILE_ID")

            logger.info("Loading DIM_CUSTOMERS (SCD2)...")
            tmp_cust = "TMP_DIM_CUSTOMERS"
            create_temp_table_like(cur, tmp_cust, cfg.dim_customers)
            exec_sql(cur, f"COPY INTO {tmp_cust} FROM @{cfg.stage_name}/{staged_customers.name} FILE_FORMAT=(FORMAT_NAME={cfg.file_format_name})")
            scd2_merge_dimension(cur, cfg.dim_customers, tmp_cust, "CUSTOMER_ID")

            logger.info("Loading DIM_POLICIES (SCD2)...")
            tmp_pol = "TMP_DIM_POLICIES"
            create_temp_table_like(cur, tmp_pol, cfg.dim_policies)
            exec_sql(cur, f"COPY INTO {tmp_pol} FROM @{cfg.stage_name}/{staged_policies.name} FILE_FORMAT=(FORMAT_NAME={cfg.file_format_name})")
            scd2_merge_dimension(cur, cfg.dim_policies, tmp_pol, "POLICY_ID")

            logger.info("Loading FACT_POLICY_TRANSACTIONS (append)...")
            tmp_fact = "TMP_FACT_POLICY_TRANSACTIONS"
            create_temp_table_like(cur, tmp_fact, cfg.fact_txns)
            exec_sql(cur, f"COPY INTO {tmp_fact} FROM @{cfg.stage_name}/{staged_claims.name} FILE_FORMAT=(FORMAT_NAME={cfg.file_format_name})")
            exec_sql(cur, f"INSERT INTO {cfg.fact_txns} SELECT * FROM {tmp_fact}")

            logger.info("Load complete. Rejects written to: %s", str(log_reject_dir))

    finally:
        try:
            ctx.close()
        except Exception:
            pass


# =============================================================================
# CLI
# =============================================================================

def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="PAS Insurance single-file pipeline (generate + load to Snowflake).")
    p.add_argument("--log-level", default="INFO", help="DEBUG/INFO/WARN/ERROR")
    p.add_argument("--out-dir", default="./pas_source_out", help="Source output dir for generated CSVs")
    p.add_argument("--n-per-file", type=int, default=125_000, help="Rows per generated source file")
    p.add_argument("--seed", type=int, default=42, help="Random seed")
    p.add_argument("--ddl-file", default="./Insurance Policy Administration - DDL(Target).txt", help="DDL file path")

    sub = p.add_subparsers(dest="command", required=True)

    sub.add_parser("generate", help="Generate source CSV files")
    loadp = sub.add_parser("load", help="Load CSVs into Snowflake (SCD2)")
    loadp.add_argument("--apply-ddl", action="store_true", help="Apply DDL file before loading (optional)")
    sub.add_parser("apply-ddl", help="Apply DDL file only")
    sub.add_parser("run", help="Generate then load")
    return p

def main() -> int:
    args = build_arg_parser().parse_args()

    cfg = PipelineConfig(
        out_dir=Path(args.out_dir),
        n_per_file=args.n_per_file,
        seed=args.seed,
        ddl_file=Path(args.ddl_file),
    )
    run_ts = utc_now_ts()
    log_file = Path("./out/logs") / f"pas_pipeline_{run_ts.strftime('%Y%m%d_%H%M%S')}.log"
    logger = setup_logging(args.log_level, log_file=log_file)

    try:
        if args.command == "generate":
            cmd_generate(cfg, logger)
            return 0

        sf = load_snowflake_config_from_env()

        if args.command == "apply-ddl":
            ctx = connect_snowflake(sf)
            try:
                with ctx.cursor() as cur:
                    apply_ddl(cur, cfg.ddl_file)
                logger.info("DDL applied.")
            finally:
                ctx.close()
            return 0

        if args.command == "load":
            cmd_load(cfg, sf, logger, apply_target_ddl=getattr(args, "apply_ddl", False))
            return 0

        if args.command == "run":
            cmd_generate(cfg, logger)
            cmd_load(cfg, sf, logger, apply_target_ddl=False)
            return 0

        logger.error("Unknown command: %s", args.command)
        return 2

    except Exception as e:
        logger.exception("Pipeline failed: %s", str(e))
        return 1

if __name__ == "__main__":
    raise SystemExit(main())