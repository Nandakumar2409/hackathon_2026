#!/usr/bin/env bash
set -euo pipefail

python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# load env vars from .env if present
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

python pas_pipeline.py run --n-per-file 10000 --log-level INFO