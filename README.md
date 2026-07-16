# PAS Insurance Pipeline

Single-file pipeline: generate PAS source CSVs and load into Snowflake with SCD2.

## Setup
1. Python 3.10+ recommended
2. `pip install -r requirements.txt`
3. Create `.env` from `.env.example` and fill values

## Run locally
- Linux/Mac: `./scripts/run_local.sh`
- Windows PowerShell: `.\scripts\run_local.ps1`
- Windows cmd: `.\scripts\run_local.bat`

Or directly:
```bash
python pas_pipeline.py generate --n-per-file 10000
python pas_pipeline.py load