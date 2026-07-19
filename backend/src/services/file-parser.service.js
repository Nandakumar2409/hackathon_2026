/**
 * Parses uploaded files (CSV, TXT, Excel) into arrays of candidate validation rule strings.
 * Each non-empty, non-header line is treated as a potential rule.
 */

export function parseUploadedFile(base64Content, fileName, mimeType) {
  const ext  = fileName.split(".").pop().toLowerCase();
  const buf  = Buffer.from(base64Content, "base64");
  const text = buf.toString("utf-8");

  let lines;
  if (ext === "csv") {
    lines = parseCsv(text);
  } else if (ext === "xlsx" || ext === "xls") {
    lines = parseExcelFallback(buf, text);
  } else {
    lines = text.split(/\r?\n/);
  }

  const rules = lines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !isHeaderLine(l));

  return { rules, fileName, rowCount: rules.length };
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/);
  return lines.map((line) => {
    // Take just the first column if CSV, or the entire line if it looks like a sentence
    const cols = splitCsvLine(line);
    if (cols.length === 1) return cols[0];
    // If first column looks like a rule description (long text), use it; otherwise join all
    return cols[0].length > 20 ? cols[0] : cols.join(" | ");
  });
}

function splitCsvLine(line) {
  const result = [];
  let current  = "";
  let inQuotes = false;
  for (const ch of line) {
    if (ch === '"')  { inQuotes = !inQuotes; continue; }
    if (ch === "," && !inQuotes) { result.push(current.trim()); current = ""; continue; }
    current += ch;
  }
  result.push(current.trim());
  return result;
}

function parseExcelFallback(buf, rawText) {
  // xlsx package not installed — attempt to parse as CSV text if the buffer is text-like
  const printable = (buf.slice(0, 8).toString("hex").match(/[0-9a-f]{2}/g) || [])
    .every((b) => parseInt(b, 16) >= 0x20 || [0x09, 0x0a, 0x0d].includes(parseInt(b, 16)));
  if (printable) return rawText.split(/\r?\n/);
  // Binary Excel file without xlsx package — return a helpful placeholder
  return ["[Excel file detected — install xlsx package on the backend to parse binary .xlsx files]"];
}

function isHeaderLine(line) {
  const lower = line.toLowerCase();
  const HEADERS = ["rule", "description", "validation", "check", "test", "id", "no.", "#", "rule_id", "rule id"];
  return HEADERS.some((h) => lower === h || lower.startsWith(h + ",") || lower.startsWith(h + "\t"));
}
