import * as execRepo     from "../repositories/execution.repository.js";
import * as fileParser   from "../services/file-parser.service.js";
import { deduplicateRules } from "../services/rule-dedup.service.js";
import { executeBatch }  from "../services/batch-execution.service.js";
import { resolveValidationType } from "../services/validation-type-resolver.service.js";
import XLSX              from "xlsx";
import PDFDocument       from "pdfkit";

// ── Submit a new batch ────────────────────────────────────────────────────────

export async function submitBatch(req, res, next) {
  try {
    const { sessionId = "anon", prompt = "", files = [] } = req.body;

    // Parse all uploaded files → flat rule list
    const allRules = [];
    const fileMeta = [];

    for (const f of files) {
      const parsed = fileParser.parseUploadedFile(f.content, f.name, f.mimeType || "");
      allRules.push(...parsed.rules);
      fileMeta.push({ name: f.name, size: f.size || 0, type: f.mimeType || "" });
    }

    // Include the raw prompt as a rule if no files, or as context when files present
    if (allRules.length === 0 && prompt.trim()) {
      allRules.push(prompt.trim());
    }

    const { unique, duplicateCount } = deduplicateRules(allRules);

    const batchId = await execRepo.createBatch({
      sessionId,
      originalPrompt: prompt || null,
      uploadedFiles:  fileMeta,
    });

    await execRepo.updateBatch(batchId, {
      total_rules:    allRules.length,
      unique_rules:   unique.length,
      duplicate_rules: duplicateCount,
    });

    // Insert each unique rule
    for (const rule of unique) {
      const valType = resolveValidationType(rule);
      await execRepo.insertRule(batchId, { ruleDescription: rule, validationType: valType });
    }

    // Mark duplicates (from original count minus unique)
    // (already filtered — no separate rows needed for duplicates)

    res.json({ data: { batchId, uniqueRules: unique.length, duplicateRules: duplicateCount } });

    // Fire-and-forget
    executeBatch(batchId).catch((err) =>
      console.error(`Batch execution error [${batchId}]:`, err.message)
    );
  } catch (err) { next(err); }
}

// ── Get batch status + rules ──────────────────────────────────────────────────

export async function getBatchStatus(req, res, next) {
  try {
    const detail = await execRepo.getBatchDetail(Number(req.params.batchId));
    if (!detail) return res.status(404).json({ error: "Batch not found." });
    res.json({ data: detail });
  } catch (err) { next(err); }
}

// ── List recent batches ───────────────────────────────────────────────────────

export async function listBatches(_req, res, next) {
  try {
    const batches = await execRepo.listBatches(50);
    res.json({ data: batches });
  } catch (err) { next(err); }
}

// ── Export batch (Excel / PDF) ────────────────────────────────────────────────

export async function exportBatch(req, res, next) {
  try {
    const { format = "excel" } = req.query;
    const detail = await execRepo.getBatchDetail(Number(req.params.batchId));
    if (!detail) return res.status(404).json({ error: "Batch not found." });

    const dateStr  = detail.created_at ? new Date(detail.created_at).toISOString().slice(0, 10) : "unknown";
    const baseName = `execution_batch_${detail.id}_${dateStr}`;
    const rules    = detail.rules || [];

    if (format === "excel") {
      // ── Build workbook ──────────────────────────────────────────────────────

      // Sheet 1 — Summary
      const summaryData = [
        ["Batch ID",         detail.id],
        ["Created",          new Date(detail.created_at).toLocaleString()],
        ["Status",           detail.status],
        ["Total Rules",      detail.total_rules],
        ["Unique Rules",     detail.unique_rules],
        ["Duplicates Removed", detail.duplicate_rules],
        ["Successful",       detail.successful_rules],
        ["Failed",           detail.failed_rules],
        ["Duration (ms)",    detail.total_duration_ms ?? ""],
        ["Original Prompt",  detail.original_prompt  ?? ""],
      ];
      const summarySheet = XLSX.utils.aoa_to_sheet(summaryData);
      summarySheet["!cols"] = [{ wch: 24 }, { wch: 40 }];

      // Sheet 2 — Rules
      const rulesHeader = [
        "Rule Description", "Validation Type", "Database", "Schema", "Table",
        "Status", "Records Validated", "Failed Records", "SQL Template Used",
        "Execution Time (ms)", "Error Message",
      ];
      const rulesRows = rules.map((r) => [
        r.rule_description,
        r.validation_type     ?? "",
        r.database_name       ?? "",
        r.schema_name         ?? "",
        r.table_name          ?? "",
        r.status,
        r.records_validated   ?? "",
        r.failed_records      ?? "",
        r.sql_template_used ? "Yes" : "No",
        r.execution_time_ms   ?? "",
        r.error_message       ?? "",
      ]);
      const rulesSheet = XLSX.utils.aoa_to_sheet([rulesHeader, ...rulesRows]);
      rulesSheet["!cols"] = [
        { wch: 50 }, { wch: 26 }, { wch: 18 }, { wch: 18 }, { wch: 20 },
        { wch: 12 }, { wch: 18 }, { wch: 16 }, { wch: 18 }, { wch: 18 }, { wch: 40 },
      ];

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, summarySheet, "Summary");
      XLSX.utils.book_append_sheet(wb, rulesSheet,   "Rules");

      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${baseName}.xlsx"`);
      return res.send(buf);
    }

    if (format === "pdf") {
      // ── Build PDF ───────────────────────────────────────────────────────────
      // cols sum = 771 pt; startX=40 → rightmost edge = 811 pt < A4 landscape 841 pt
      const PDF_COLS    = [210, 95, 68, 68, 68, 52, 68, 68, 74];
      const PDF_HEADERS = ["Rule Description", "Type", "Database", "Schema", "Table", "Status", "Records", "Failed", "Template"];
      const PDF_STARTX  = 40;
      const PDF_TOTAL_W = PDF_COLS.reduce((a, b) => a + b, 0);

      function drawTableHeader(doc, y) {
        doc.font("Helvetica-Bold").fontSize(8);
        PDF_HEADERS.forEach((h, i) => {
          const x = PDF_STARTX + PDF_COLS.slice(0, i).reduce((a, b) => a + b, 0);
          doc.text(h, x, y, { width: PDF_COLS[i] - 4, lineBreak: false });
        });
        const lineY = y + 14;
        doc.moveTo(PDF_STARTX, lineY).lineTo(PDF_STARTX + PDF_TOTAL_W, lineY).stroke();
        doc.font("Helvetica").fontSize(7.5);
        return lineY + 4;
      }

      const doc = new PDFDocument({ margin: 40, size: "A4", layout: "landscape" });
      doc.on("error", (err) => console.error("PDFDocument stream error:", err.message));

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${baseName}.pdf"`);
      doc.pipe(res);

      // Title
      doc.fontSize(16).font("Helvetica-Bold").text("Execution Results", { align: "center" });
      doc.moveDown(0.4);
      doc.fontSize(10).font("Helvetica").text(
        `Batch #${detail.id}  ·  ${detail.created_at ? new Date(detail.created_at).toLocaleString() : ""}  ·  Status: ${detail.status}`,
        { align: "center" }
      );
      doc.moveDown(0.8);

      // Summary row
      const summaryLine = [
        `Total: ${detail.total_rules}`,
        `Unique: ${detail.unique_rules}`,
        `Duplicates Removed: ${detail.duplicate_rules}`,
        `Successful: ${detail.successful_rules}`,
        `Failed: ${detail.failed_rules}`,
        detail.total_duration_ms != null ? `Duration: ${(detail.total_duration_ms / 1000).toFixed(1)}s` : "",
      ].filter(Boolean).join("   ");
      doc.fontSize(9).text(summaryLine, { align: "left" });
      doc.moveDown(0.8);

      let y = drawTableHeader(doc, doc.y);

      for (const r of rules) {
        if (y > doc.page.height - 60) {
          doc.addPage();
          y = drawTableHeader(doc, 40);
        }
        const cells = [
          (r.rule_description || "").slice(0, 55) + (r.rule_description?.length > 55 ? "…" : ""),
          r.validation_type   ?? "",
          r.database_name     ?? "",
          r.schema_name       ?? "",
          r.table_name        ?? "",
          r.status,
          r.records_validated != null ? String(r.records_validated) : "—",
          r.failed_records    != null ? String(r.failed_records)    : "—",
          r.sql_template_used ? "Cache Hit" : "—",
        ];
        cells.forEach((cell, i) => {
          const x = PDF_STARTX + PDF_COLS.slice(0, i).reduce((a, b) => a + b, 0);
          doc.text(cell, x, y, { width: PDF_COLS[i] - 4, lineBreak: false });
        });
        y += 13;
      }

      if (rules.length === 0) {
        doc.text("No rules in this batch.", PDF_STARTX, y);
      }

      doc.end();
      return;
    }

    res.status(400).json({ error: "Unknown format. Use ?format=excel or ?format=pdf" });
  } catch (err) { next(err); }
}
