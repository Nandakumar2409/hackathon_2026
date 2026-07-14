import argparse
import subprocess
import sys
from datetime import datetime
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="Run ETL and capture stdout/stderr to stable log files.")
    parser.add_argument("--run-type", default="INCREMENTAL", choices=["FULL", "INCREMENTAL"])
    parser.add_argument("--data-dir", default="data/raw")
    parser.add_argument("--append", action="store_true", help="Append to log files instead of overwrite")
    parser.add_argument(
        "--python-exe",
        default=sys.executable,
        help="Python interpreter path used to run etl_incremental_upsert.py",
    )
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[1]
    etl_script = repo_root / "src" / "etl_incremental_upsert.py"

    out_log = repo_root / "etl_run_out.log"
    err_log = repo_root / "etl_run_err.log"

    mode = "a" if args.append else "w"

    cmd = [
        args.python_exe,
        str(etl_script),
        "--data-dir",
        args.data_dir,
        "--run-type",
        args.run_type,
    ]

    started_at = datetime.now().isoformat(timespec="seconds")
    with out_log.open(mode, encoding="utf-8") as out_f, err_log.open(mode, encoding="utf-8") as err_f:
        out_f.write(f"\n[{started_at}] START {args.run_type} ETL\n")
        err_f.write(f"\n[{started_at}] START {args.run_type} ETL\n")

        proc = subprocess.run(cmd, cwd=repo_root, stdout=out_f, stderr=err_f, text=True)

        ended_at = datetime.now().isoformat(timespec="seconds")
        out_f.write(f"[{ended_at}] END ETL exit_code={proc.returncode}\n")
        err_f.write(f"[{ended_at}] END ETL exit_code={proc.returncode}\n")

    print(f"ETL completed with exit_code={proc.returncode}")
    print(f"stdout log: {out_log}")
    print(f"stderr log: {err_log}")
    return proc.returncode


if __name__ == "__main__":
    raise SystemExit(main())
