$ErrorActionPreference = "Stop"

python -m venv .venv
. .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt

if (Test-Path .env) {
  Get-Content .env | ForEach-Object {
    if ($_ -match "^\s*#") { return }
    if ($_ -match "^\s*$") { return }
    $pair = $_.Split("=",2)
    [System.Environment]::SetEnvironmentVariable($pair[0], $pair[1])
  }
}

python .\pas_pipeline.py run --n-per-file 10000 --log-level INFO