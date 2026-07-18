from pathlib import Path
import re

import pandas as pd
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter


MAPPING_COLUMNS = [
    "Source Table(s)",
    "Source Column(s)",
    "Target Column",
    "Transformation Logic",
    "Business Rule",
]


def _clean_cell(value: str) -> str:
    return value.strip().strip("`")


def parse_markdown_table(lines: list[str], start_idx: int) -> tuple[pd.DataFrame, int]:
    rows: list[list[str]] = []
    i = start_idx

    # Skip header and separator lines.
    i += 2
    while i < len(lines):
        line = lines[i].rstrip()
        if not line.startswith("|"):
            break
        if line.strip() == "|---|---|---|---|---|":
            i += 1
            continue

        parts = [p.strip() for p in line.split("|")][1:-1]
        if len(parts) == len(MAPPING_COLUMNS):
            rows.append([_clean_cell(p) for p in parts])
        i += 1

    df = pd.DataFrame(rows, columns=MAPPING_COLUMNS)
    return df, i


def parse_reverse_mapping(markdown_text: str) -> tuple[dict[str, pd.DataFrame], pd.DataFrame, list[str]]:
    lines = markdown_text.splitlines()

    target_pattern = re.compile(r"^## Target\s+\d+:\s+(.+?)\s*->\s*(.+?)\s*$")

    target_frames: dict[str, pd.DataFrame] = {}
    summary_rows: list[dict[str, str]] = []
    output_files: list[str] = []

    i = 0
    while i < len(lines):
        line = lines[i].strip()
        m = target_pattern.match(line)
        if m:
            target_table = m.group(1).strip()
            target_file = m.group(2).strip()
            target_key = target_table.replace("dbo.", "")[:31]

            # Find markdown table start after target heading.
            j = i + 1
            while j < len(lines) and not lines[j].startswith("| Source Table(s) |"):
                j += 1

            if j < len(lines):
                df, i = parse_markdown_table(lines, j)
                df.insert(0, "Target File", target_file)
                df.insert(0, "Target Table", target_table)
                target_frames[target_key] = df
                summary_rows.append(
                    {
                        "Target Table": target_table,
                        "Target File": target_file,
                        "Mapping Rows": str(len(df)),
                    }
                )
                continue

        if line == "## Output Contract":
            k = i + 1
            while k < len(lines):
                l = lines[k].strip()
                if not l:
                    k += 1
                    continue
                if re.match(r"^\d+\.\s+", l):
                    output_files.append(re.sub(r"^\d+\.\s+", "", l).strip())
                    k += 1
                    continue
                if l.startswith("Combined output"):
                    break
                k += 1

        i += 1

    summary_df = pd.DataFrame(summary_rows)
    output_df = pd.DataFrame({"Output Files": output_files})
    return target_frames, summary_df, output_df


def style_header(ws) -> None:
    header_fill = PatternFill(start_color="1F4E78", end_color="1F4E78", fill_type="solid")
    for cell in ws[1]:
        cell.font = Font(color="FFFFFF", bold=True)
        cell.fill = header_fill
        cell.alignment = Alignment(vertical="top", wrap_text=True)


def auto_fit_columns(writer: pd.ExcelWriter, sheet_name: str, df: pd.DataFrame) -> None:
    ws = writer.sheets[sheet_name]
    ws.freeze_panes = "A2"
    for idx, col in enumerate(df.columns, start=1):
        values = [str(col)] + [str(v) for v in df[col].head(400).tolist()]
        max_len = max(len(v) for v in values) if values else 10
        ws.column_dimensions[get_column_letter(idx)].width = min(max(18, max_len + 2), 90)


def main() -> None:
    project_root = Path(__file__).resolve().parents[1]
    source_md = project_root / "docs" / "reporting_reverse_etl_mapping.md"
    output_xlsx = project_root / "docs" / "reporting_reverse_etl_mapping.xlsx"

    md_text = source_md.read_text(encoding="utf-8")
    target_frames, summary_df, output_df = parse_reverse_mapping(md_text)

    if summary_df.empty or not target_frames:
        raise RuntimeError("No target mappings were parsed from reporting_reverse_etl_mapping.md")

    with pd.ExcelWriter(output_xlsx, engine="openpyxl") as writer:
        summary_df.to_excel(writer, index=False, sheet_name="Summary")
        auto_fit_columns(writer, "Summary", summary_df)
        style_header(writer.sheets["Summary"])

        for sheet_name, df in target_frames.items():
            safe_sheet = sheet_name[:31]
            df.to_excel(writer, index=False, sheet_name=safe_sheet)
            auto_fit_columns(writer, safe_sheet, df)
            style_header(writer.sheets[safe_sheet])

        output_df.to_excel(writer, index=False, sheet_name="Output_Contract")
        auto_fit_columns(writer, "Output_Contract", output_df)
        style_header(writer.sheets["Output_Contract"])

    print(f"Created reverse ETL mapping workbook: {output_xlsx}")
    print(f"Targets exported: {len(target_frames)}")


if __name__ == "__main__":
    main()
