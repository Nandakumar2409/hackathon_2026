import argparse
import csv
import random
from datetime import date, timedelta
from pathlib import Path

try:
    from faker import Faker
except Exception:
    class Faker:  # type: ignore[override]
        _first = ["Liam", "Olivia", "Noah", "Emma", "Ava", "Mason", "Sophia", "Ethan"]
        _last = ["Smith", "Johnson", "Williams", "Brown", "Davis", "Miller", "Wilson", "Moore"]
        _streets = ["Main St", "Oak Ave", "Maple Dr", "Cedar Ln", "Pine St"]
        _cities = ["Austin", "Dallas", "Houston", "Seattle", "Denver", "Phoenix", "Miami"]
        _states = ["TX", "CA", "FL", "WA", "CO", "AZ", "NY"]

        @staticmethod
        def seed(seed: int):
            random.seed(seed)

        def __init__(self, locale: str = "en_US"):
            self.locale = locale

        def first_name(self) -> str:
            return random.choice(self._first)

        def last_name(self) -> str:
            return random.choice(self._last)

        def street_address(self) -> str:
            return f"{random.randint(100, 9999)} {random.choice(self._streets)}"

        def city(self) -> str:
            return random.choice(self._cities)

        def state_abbr(self) -> str:
            return random.choice(self._states)

        def postcode(self) -> str:
            return f"{random.randint(10000, 99999)}"

        def sentence(self, nb_words: int = 8) -> str:
            words = ["incident", "reported", "vehicle", "property", "damage", "traffic", "claim", "adjuster"]
            return " ".join(random.choice(words) for _ in range(nb_words)).capitalize() + "."

        def name(self) -> str:
            return f"{self.first_name()} {self.last_name()}"

        def bothify(self, text: str) -> str:
            out = []
            for ch in text:
                if ch == "?":
                    out.append(chr(random.randint(ord("A"), ord("Z"))))
                elif ch == "#":
                    out.append(str(random.randint(0, 9)))
                else:
                    out.append(ch)
            return "".join(out)


RISK_HEADERS = [
    "RISK_PROFILE_ID",
    "CUSTOMER_ID",
    "RISK_TIER",
    "UNDERWRITING_SCORE",
    "GEOGRAPHIC_RISK_ZONE",
    "GEO_RISK_SCORE",
    "CATASTROPHE_EXPOSURE",
    "PRIOR_CLAIMS_COUNT",
    "PRIOR_CLAIMS_AMT",
    "YEARS_DRIVING_EXP",
    "MVR_VIOLATIONS",
    "DUI_FLAG",
    "PROPERTY_AGE_YEARS",
    "CONSTRUCTION_TYPE",
    "PROTECTION_CLASS",
    "RISK_ATTRIBUTES_SER",
    "INSPECTION_RESULTS_SER",
    "TERRITORY_CODE",
    "EFFECTIVE_DATE",
    "EXPIRATION_DATE",
    "LAST_REVIEW_DATE",
    "REVIEWER_ID",
    "TEST_CASE_MARKER",
]

CUSTOMER_HEADERS = [
    "CUSTOMER_ID",
    "FIRST_NAME",
    "LAST_NAME",
    "DATE_OF_BIRTH",
    "GENDER",
    "EMAIL",
    "PHONE_PRIMARY",
    "PHONE_SECONDARY",
    "MAILING_ADDRESS",
    "RESIDENCE_ADDRESS",
    "CUSTOMER_SEGMENT",
    "OCCUPATION_CODE",
    "ANNUAL_INCOME_BAND",
    "CREDIT_SCORE_RANGE",
    "DEMOGRAPHICS_KV",
    "COMMUNICATION_PREFS",
    "RISK_PROFILE_ID",
    "ACCOUNT_STATUS",
    "CREATED_DATE",
    "TEST_CASE_MARKER",
]

POLICY_HEADERS = [
    "POLICY_ID",
    "CUSTOMER_ID",
    "POLICY_NUMBER",
    "LINE_OF_BUSINESS",
    "PRODUCT_CODE",
    "PRODUCT_NAME",
    "POLICY_STATUS",
    "LIFECYCLE_EVENT",
    "EFFECTIVE_DATE",
    "EXPIRATION_DATE",
    "ISSUE_DATE",
    "CANCELLATION_DATE",
    "CANCELLATION_REASON",
    "TERM_MONTHS",
    "GROSS_WRITTEN_PREM",
    "NET_PREMIUM",
    "POLICY_TAX",
    "COMMISSION_AMT",
    "COMMISSION_PCT",
    "AGENT_BROKER_ID",
    "UNDERWRITER_ID",
    "COVERAGE_DETAILS_SER",
    "ENDORSEMENTS_HIST",
    "PAYMENT_PLAN",
    "BILLING_METHOD",
    "RENEWAL_COUNT",
    "TEST_CASE_MARKER",
]

CLAIM_HEADERS = [
    "CLAIM_ID",
    "POLICY_ID",
    "CUSTOMER_ID",
    "CLAIM_NUMBER",
    "DATE_OF_LOSS",
    "DATE_REPORTED",
    "DATE_CLOSED",
    "CLAIM_STATUS",
    "LOSS_TYPE",
    "CAUSE_OF_LOSS",
    "LOSS_LOCATION",
    "CLAIMINANT_NAME",
    "CLAIMANT_TYPE",
    "PAID_LOSS_AMT",
    "PAID_EXPENSE_AMT",
    "OUTSTANDING_RESERVE",
    "TOTAL_INCURRED",
    "DEDUCTIBLE_APPLIED",
    "SUBROGATION_AMT",
    "ADJUSTER_ID",
    "LITIGATION_FLAG",
    "FAULT_PERCENTAGE",
    "CLAIM_PAYMENTS_SER",
    "VEHICLE_PROPERTY_SER",
    "COVERAGE_CODE_APPLIED",
    "SIU_REFERRAL_FLAG",
    "TEST_CASE_MARKER",
]


def fmt_id(prefix: str, year: int, idx: int) -> str:
    return f"{prefix}-{year}-{idx:06d}"


def pick_marker(rng: random.Random, marker_weights):
    roll = rng.random()
    cumulative = 0.0
    for marker, weight in marker_weights:
        cumulative += weight
        if roll <= cumulative:
            return marker
    return marker_weights[-1][0]


def random_date_between(rng: random.Random, start: date, end: date) -> date:
    return start + timedelta(days=rng.randint(0, (end - start).days))


def write_risk_profiles(path: Path, n: int, year: int, rng: random.Random):
    markers = [
        ("CLEAN_ROW", 0.92),
        ("ERR_DUPLICATE_KEY", 0.02),
        ("ERR_ORPHAN_REFERENCE", 0.02),
        ("ERR_MALFORMED_JSON", 0.02),
        ("ERR_NEGATIVE_AMOUNT", 0.01),
        ("ERR_BROKEN_PIPE", 0.01),
    ]

    states = ["TX", "CA", "FL", "NY", "WA", "AZ", "IL", "NC", "GA", "CO"]
    risk_tiers = ["PREFERRED", "STANDARD", "SUBSTANDARD", "DECLINED"]
    catastrophe = ["HURRICANE", "EARTHQUAKE", "FLOOD", "WILDFIRE", "NONE"]
    constructions = ["FRAME", "MASONRY", "STEEL", "MIXED"]

    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(RISK_HEADERS)

        for i in range(1, n + 1):
            marker = pick_marker(rng, markers)
            rid = fmt_id("RP", year, i)
            cid = fmt_id("CUST", year, i)

            if marker == "ERR_DUPLICATE_KEY" and i > 1:
                rid = fmt_id("RP", year, rng.randint(1, i - 1))
            if marker == "ERR_ORPHAN_REFERENCE":
                cid = fmt_id("CUST", 2099, i)

            state = rng.choice(states)
            uw_score = rng.randint(1, 1000)
            prior_claims_amt = round(rng.uniform(0, 25000), 2)
            if marker == "ERR_NEGATIVE_AMOUNT":
                prior_claims_amt = -abs(prior_claims_amt)

            years_drv = rng.choice(["", rng.randint(0, 60)])
            prop_age = rng.choice(["", rng.randint(0, 120)])

            effective = random_date_between(rng, date(2025, 1, 1), date(2026, 12, 31))
            expiration = effective + timedelta(days=365)
            last_review = effective + timedelta(days=rng.randint(1, 300))

            risk_attr = (
                f"vehicle{{year:{rng.randint(2005, 2026)}|make:{rng.choice(['Toyota','Honda','Ford'])}|model:{rng.choice(['Camry','Civic','F150'])}}};"
                f"driver{{age:{rng.randint(18, 85)}|miles:{rng.randint(1000, 30000)}}}"
            )
            insp = (
                f"INSP-{rng.randint(1,999):03d}:{effective.isoformat()}:PASSED:"
                f"roof=Good,plumbing={rng.choice(['Good','Fair','Poor'])}"
            )

            if marker == "ERR_MALFORMED_JSON":
                risk_attr = "vehicle{year:2022|make"
                insp = "INSP-001:2026-01-10:PASSED:roof"
            if marker == "ERR_BROKEN_PIPE":
                risk_attr = "vehicle{year:2022|make:Toyota||model:Camry}"

            writer.writerow(
                [
                    rid,
                    cid,
                    rng.choice(risk_tiers),
                    uw_score,
                    f"ZONE-{state}-CAT{rng.randint(1, 5)}",
                    f"{rng.uniform(0, 10):.2f}",
                    rng.choice(catastrophe),
                    rng.randint(0, 8),
                    f"{prior_claims_amt:.2f}",
                    years_drv,
                    rng.randint(0, 8),
                    rng.choice(["Y", "N"]),
                    prop_age,
                    rng.choice(constructions),
                    rng.randint(1, 10),
                    risk_attr,
                    insp,
                    f"TERR-{rng.randint(100, 999)}",
                    effective.isoformat(),
                    expiration.isoformat(),
                    last_review.isoformat(),
                    f"UW-{rng.randint(10, 99)}",
                    marker,
                ]
            )


def write_customers(path: Path, n: int, year: int, rng: random.Random, fake: Faker):
    markers = [
        ("CLEAN_ROW", 0.92),
        ("ERR_DUPLICATE_KEY", 0.02),
        ("ERR_ORPHAN_REFERENCE", 0.015),
        ("ERR_AGE_UNDER_18", 0.015),
        ("ERR_MALFORMED_JSON", 0.015),
        ("ERR_BROKEN_PIPE", 0.015),
    ]

    segments = ["INDIVIDUAL", "COMMERCIAL", "HIGH_NET_WORTH"]
    statuses = ["ACTIVE", "SUSPENDED", "CLOSED"]

    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(CUSTOMER_HEADERS)

        for i in range(1, n + 1):
            marker = pick_marker(rng, markers)
            cid = fmt_id("CUST", year, i)
            rid = fmt_id("RP", year, i)

            if marker == "ERR_DUPLICATE_KEY" and i > 1:
                cid = fmt_id("CUST", year, rng.randint(1, i - 1))
            if marker == "ERR_ORPHAN_REFERENCE":
                rid = fmt_id("RP", 2099, i)

            first_name = fake.first_name()
            last_name = fake.last_name()

            if marker == "ERR_AGE_UNDER_18":
                dob = random_date_between(rng, date(2010, 1, 1), date(2012, 12, 31))
            else:
                dob = random_date_between(rng, date(1945, 1, 1), date(2008, 12, 31))

            street_m = fake.street_address().replace("|", " ")
            city_m = fake.city().replace("|", " ")
            state_m = fake.state_abbr().replace("|", " ")
            zip_m = fake.postcode().replace("|", " ")

            street_r = fake.street_address().replace("|", " ")
            city_r = fake.city().replace("|", " ")
            state_r = fake.state_abbr().replace("|", " ")
            zip_r = fake.postcode().replace("|", " ")

            mailing_address = f"{street_m}|{city_m}|{state_m}|{zip_m}|USA"
            residence_address = f"{street_r}|{city_r}|{state_r}|{zip_r}|USA"

            if marker == "ERR_BROKEN_PIPE":
                mailing_address = f"{street_m}|{city_m}|{state_m}"

            demographics = f"marital_status={rng.choice(['Single','Married'])};dependents={rng.randint(0,4)}"
            comm_prefs = f"channel:{rng.choice(['email','sms'])};freq:{rng.choice(['monthly','quarterly'])};lang:en"

            if marker == "ERR_MALFORMED_JSON":
                demographics = "marital_status|Married;dependents"
                comm_prefs = "channel-email;freq"

            writer.writerow(
                [
                    cid,
                    first_name,
                    last_name,
                    dob.isoformat(),
                    rng.choice(["M", "F", "O"]),
                    f"cust{i:06d}_{first_name.lower()}@gmail.com",
                    f"+1-555-{rng.randint(1000,9999)}",
                    "" if rng.random() < 0.6 else f"+1-555-{rng.randint(1000,9999)}",
                    mailing_address,
                    residence_address,
                    rng.choice(segments),
                    f"{rng.randint(10,55):02d}-{rng.randint(1000,9999)}",
                    f"{rng.choice([25000,50000,75000,100000,150000])}-{rng.choice([49999,74999,99999,149999,199999])}",
                    rng.choice(["550-649", "650-699", "700-749", "750-800"]),
                    demographics,
                    comm_prefs,
                    rid,
                    rng.choice(statuses),
                    random_date_between(rng, date(2023, 1, 1), date(2026, 12, 31)).isoformat(),
                    marker,
                ]
            )


def write_policies(path: Path, n: int, year: int, rng: random.Random):
    markers = [
        ("CLEAN_ROW", 0.92),
        ("ERR_DUPLICATE_KEY", 0.02),
        ("ERR_ORPHAN_REFERENCE", 0.02),
        ("ERR_NEGATIVE_AMOUNT", 0.02),
        ("ERR_MALFORMED_JSON", 0.02),
    ]

    line_to_product = {
        "AUTO": "Standard Auto",
        "HOME": "Home Secure",
        "LIFE": "Life Shield",
        "COMMERCIAL": "Biz Protect",
    }

    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(POLICY_HEADERS)

        for i in range(1, n + 1):
            marker = pick_marker(rng, markers)
            pid = fmt_id("POL", year, i)
            cid = fmt_id("CUST", year, i)

            if marker == "ERR_DUPLICATE_KEY" and i > 1:
                pid = fmt_id("POL", year, rng.randint(1, i - 1))
            if marker == "ERR_ORPHAN_REFERENCE":
                cid = fmt_id("CUST", 2099, i)

            lob = rng.choice(["AUTO", "HOME", "LIFE", "COMMERCIAL"])
            product_code = f"PROD-{rng.randint(1, 9)}"
            product_name = line_to_product[lob]
            policy_status = rng.choice(["IN_FORCE", "LAPSED", "CANCELLED", "EXPIRED", "PENDING"])
            lifecycle = rng.choice(["NEW_BUSINESS", "RENEWAL", "ENDORSEMENT", "CANCEL"])

            eff = random_date_between(rng, date(2025, 1, 1), date(2026, 12, 31))
            term_months = rng.choice([6, 12])
            exp = eff + timedelta(days=180 if term_months == 6 else 365)
            issue = eff - timedelta(days=rng.randint(1, 25))

            cancellation_date = ""
            cancellation_reason = ""
            if policy_status in {"CANCELLED", "LAPSED", "EXPIRED"} and rng.random() < 0.7:
                cancellation_date = (eff + timedelta(days=rng.randint(1, max(2, (exp - eff).days - 1)))).isoformat()
                cancellation_reason = rng.choice(["NON_PAYMENT", "INSURED_REQUEST", "UNDERWRITING", "OTHER"])

            gross = round(rng.uniform(600, 10000), 2)
            tax = round(gross * rng.uniform(0.04, 0.12), 2)
            commission_pct = round(rng.uniform(5, 18), 2)
            commission_amt = round(gross * commission_pct / 100, 2)
            net = round(gross - tax - commission_amt, 2)

            if marker == "ERR_NEGATIVE_AMOUNT":
                net = -abs(net)

            coverage = (
                f"COV001:BI:100k/300k:{rng.choice([250,500,1000])}:Y;"
                f"COV002:PD:50k:{rng.choice([250,500])}:Y"
            )
            endorsements = f"{eff.isoformat()}:ADD_DRIVER:{rng.choice(['John','Jane','Mike'])}:+$120"

            if marker == "ERR_MALFORMED_JSON":
                coverage = "COV001-BI-100k/300k"
                endorsements = "2026-03-01|ADD_DRIVER|John"

            writer.writerow(
                [
                    pid,
                    cid,
                    f"NX-{rng.randint(100000, 999999)}",
                    lob,
                    product_code,
                    product_name,
                    policy_status,
                    lifecycle,
                    eff.isoformat(),
                    exp.isoformat(),
                    issue.isoformat(),
                    cancellation_date,
                    cancellation_reason,
                    term_months,
                    f"{gross:.2f}",
                    f"{net:.2f}",
                    f"{tax:.2f}",
                    f"{commission_amt:.2f}",
                    f"{commission_pct:.2f}",
                    f"BRK-{rng.randint(100, 999)}",
                    f"UW-{rng.randint(10, 99)}",
                    coverage,
                    endorsements,
                    rng.choice(["ANNUAL", "SEMI_ANNUAL", "QUARTERLY", "MONTHLY"]),
                    rng.choice(["EFT", "CREDIT_CARD", "INVOICE"]),
                    rng.randint(0, 10),
                    marker,
                ]
            )


def write_claims(path: Path, n: int, year: int, rng: random.Random, fake: Faker):
    markers = [
        ("CLEAN_ROW", 0.91),
        ("ERR_DUPLICATE_KEY", 0.02),
        ("ERR_ORPHAN_REFERENCE", 0.02),
        ("ERR_NEGATIVE_AMOUNT", 0.015),
        ("ERR_MISMATCH_TOTAL", 0.015),
        ("ERR_BROKEN_PIPE", 0.01),
        ("ERR_MALFORMED_JSON", 0.01),
    ]

    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(CLAIM_HEADERS)

        for i in range(1, n + 1):
            marker = pick_marker(rng, markers)
            clid = fmt_id("CLM", year, i)
            pid = fmt_id("POL", year, i)
            cid = fmt_id("CUST", year, i)

            if marker == "ERR_DUPLICATE_KEY" and i > 1:
                clid = fmt_id("CLM", year, rng.randint(1, i - 1))
            if marker == "ERR_ORPHAN_REFERENCE":
                if rng.random() < 0.5:
                    pid = fmt_id("POL", 2099, i)
                else:
                    cid = fmt_id("CUST", 2099, i)

            dol = random_date_between(rng, date(2025, 1, 1), date(2026, 12, 15))
            drp = dol + timedelta(days=rng.randint(0, 30))
            status = rng.choice(["OPEN", "CLOSED", "REOPENED", "DENIED", "SUBROGATION"])
            dcl = "" if status == "OPEN" else (drp + timedelta(days=rng.randint(5, 120))).isoformat()

            paid_loss = round(rng.uniform(0, 10000), 2)
            paid_exp = round(rng.uniform(0, 2500), 2)
            reserve = round(rng.uniform(0, 5000), 2)
            total = round(paid_loss + paid_exp + reserve, 2)

            if marker == "ERR_NEGATIVE_AMOUNT":
                paid_loss = -abs(paid_loss)
                total = round(paid_loss + paid_exp + reserve, 2)
            if marker == "ERR_MISMATCH_TOTAL":
                total = round(total + rng.uniform(10, 250), 2)

            loss_street = fake.street_address().replace("|", " ")
            loss_city = fake.city().replace("|", " ")
            loss_state = fake.state_abbr().replace("|", " ")
            loss_zip = fake.postcode().replace("|", " ")
            lat = f"{rng.uniform(25.0, 49.0):.6f}"
            lon = f"{-rng.uniform(67.0, 124.0):.6f}"
            loss_location = f"{loss_street}|{loss_city}|{loss_state}|{loss_zip}|{lat}|{lon}"

            if marker == "ERR_BROKEN_PIPE":
                loss_location = f"{loss_street}|{loss_city}|{loss_state}"

            claim_payments = f"PMT01:{drp.isoformat()}:INDEMNITY:{abs(paid_loss):.2f}:CHECK:CLEARED"
            vehicle_property = f"asset_type=Vehicle;make={rng.choice(['Honda','Toyota','Ford'])};vin={fake.bothify(text='?##???######')}"
            if marker == "ERR_MALFORMED_JSON":
                claim_payments = "PMT01|2026-03-20|INDEMNITY"
                vehicle_property = "asset_type:Vehicle;make"

            writer.writerow(
                [
                    clid,
                    pid,
                    cid,
                    f"CL-REF-{rng.randint(100000, 999999)}",
                    dol.isoformat(),
                    drp.isoformat(),
                    dcl,
                    status,
                    rng.choice(["COLLISION", "THEFT", "FIRE", "WATER", "LIABILITY", "OTHER"]),
                    fake.sentence(nb_words=8).replace("\n", " "),
                    loss_location,
                    fake.name(),
                    rng.choice(["INSURED", "THIRD_PARTY"]),
                    f"{paid_loss:.2f}",
                    f"{paid_exp:.2f}",
                    f"{reserve:.2f}",
                    f"{total:.2f}",
                    f"{round(rng.uniform(0, 2500), 2):.2f}",
                    f"{round(rng.uniform(0, 1500), 2):.2f}",
                    f"ADJ-{rng.randint(100, 999)}",
                    rng.choice(["Y", "N"]),
                    rng.randint(0, 100),
                    claim_payments,
                    vehicle_property,
                    rng.choice(["COV001", "COV002", "COV003"]),
                    rng.choice(["Y", "N"]),
                    marker,
                ]
            )


def main():
    parser = argparse.ArgumentParser(description="Generate high-volume insurance source CSV files.")
    parser.add_argument("--output-dir", default="data/raw", help="Output directory for CSV files.")
    parser.add_argument("--records", type=int, default=105000, help="Rows per file.")
    parser.add_argument("--year", type=int, default=2026, help="ID year segment.")
    parser.add_argument("--seed", type=int, default=42, help="Random seed.")
    args = parser.parse_args()

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    rng = random.Random(args.seed)
    fake = Faker("en_US")
    Faker.seed(args.seed)

    write_risk_profiles(out_dir / "Risk_Profiles_Source.csv", args.records, args.year, rng)
    write_customers(out_dir / "Customers_Source.csv", args.records, args.year, rng, fake)
    write_policies(out_dir / "Policies_Source.csv", args.records, args.year, rng)
    write_claims(out_dir / "Claims_Source.csv", args.records, args.year, rng, fake)

    print(f"Generated 4 files with {args.records} rows each at {out_dir}")


if __name__ == "__main__":
    main()
