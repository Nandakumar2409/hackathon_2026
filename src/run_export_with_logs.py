import argparse
import subprocess
import sys
from datetime import datetime
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="Run reverse ETL export and capture stdout/stderr to stable log files.")
    parser.add_argument("--run-type", default="FULL", choices=["FULL", "INCREMENTAL"])
    parser.add_argument("--output-dir", default="data/export")
    parser.add_argument("--row-limit", type=int, default=10000)
    parser.add_argument("--append", action="store_true", help="Append to log files instead of overwrite")
    parser.add_argument(
        "--python-exe",
        default=sys.executable,
        help="Python interpreter path used to run export_reporting_to_csv.py",
    )
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[1]
    export_script = repo_root / "src" / "export_reporting_to_csv.py"

    out_log = repo_root / "export_run_out.log"
    err_log = repo_root / "export_run_err.log"

    mode = "a" if args.append else "w"

    cmd = [
        args.python_exe,
        str(export_script),
        "--run-type",
        args.run_type,
        "--output-dir",
        args.output_dir,
        "--row-limit",
        str(args.row_limit),
    ]

    started_at = datetime.now().isoformat(timespec="seconds")
    with out_log.open(mode, encoding="utf-8") as out_f, err_log.open(mode, encoding="utf-8") as err_f:
        out_f.write(f"\n[{started_at}] START {args.run_type} REPORT_EXPORT\n")
        err_f.write(f"\n[{started_at}] START {args.run_type} REPORT_EXPORT\n")

        proc = subprocess.run(cmd, cwd=repo_root, stdout=out_f, stderr=err_f, text=True)

        ended_at = datetime.now().isoformat(timespec="seconds")
        out_f.write(f"[{ended_at}] END REPORT_EXPORT exit_code={proc.returncode}\n")
        err_f.write(f"[{ended_at}] END REPORT_EXPORT exit_code={proc.returncode}\n")

    print(f"Report export completed with exit_code={proc.returncode}")
    print(f"stdout log: {out_log}")
    print(f"stderr log: {err_log}")
    return proc.returncode


if __name__ == "__main__":
    raise SystemExit(main())
