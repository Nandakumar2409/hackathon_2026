/**
 * GitHub Repository Scanner
 *
 * Performs a full initial scan of a GitHub repository:
 *  1. Fetch the complete file tree
 *  2. Download each supported file
 *  3. Detect file type and parse deterministically
 *  4. Fall back to LLM for unstructured mapping documents
 *  5. Store all results in PostgreSQL
 *  6. Mark removed files as inactive
 *
 * The repository is NEVER accessed again at user-request time.
 * All runtime queries go to PostgreSQL.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config/env.js";
import * as github from "../connectors/github.connector.js";
import * as repo   from "../repositories/github.repository.js";
import { parseSql }    from "../parsers/sql-parser.js";
import { parsePython } from "../parsers/python-parser.js";
import { parseDbtModel, parseDbtYaml } from "../parsers/dbt-parser.js";
import * as activityLog from "./activity-log.service.js";

// ── File type detection ───────────────────────────────────────────────────────

const TYPE_MAP = [
  { rx: /\.(sql)$/i,                   type: "sql"             },
  { rx: /\.(py)$/i,                    type: "python"          },
  { rx: /\.(ipynb)$/i,                 type: "python"          },
  { rx: /models\/.*\.sql$/i,           type: "dbt"             },
  { rx: /dbt_project\.yml$/i,          type: "dbt"             },
  { rx: /schema\.ya?ml$/i,             type: "dbt"             },
  { rx: /\.(csv)$/i,                   type: "csv"             },
  { rx: /\.(json)$/i,                  type: "json"            },
  { rx: /\.(xml)$/i,                   type: "xml"             },
  { rx: /\.(xlsx?|xls)$/i,             type: "excel"           },
  { rx: /\.(dtsx)$/i,                  type: "ssis"            },
  { rx: /\/pipeline\/.*\.json$/i,      type: "adf"             },
  { rx: /\/linkedService\/.*\.json$/i, type: "adf"             },
  { rx: /\/dataflow\/.*\.json$/i,      type: "adf"             },
  { rx: /\.(proc|prc|pkb|pks)$/i,      type: "stored_procedure"},
];

const SUPPORTED_TYPES = new Set(["sql","python","dbt","csv","json","xml","spark","ssis","adf","stored_procedure"]);

export function detectFileType(filePath) {
  for (const { rx, type } of TYPE_MAP) {
    if (rx.test(filePath)) return type;
  }
  const ext = path.extname(filePath).toLowerCase();
  return ext || "other";
}

export function isSupportedFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const supported = [".sql",".py",".ipynb",".csv",".json",".xml",".dtsx",".proc",".prc",".pkb",".pks"];
  if (!supported.includes(ext)) return false;

  // Skip common non-ETL directories
  const skipDirs = ["/node_modules/","/__pycache__/","/.git/","/.venv/","/venv/","/dist/","/build/","/target/"];
  return !skipDirs.some((d) => filePath.includes(d));
}

// ── Hash helper ───────────────────────────────────────────────────────────────

function sha256(content) {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

// ── Parsing dispatch ──────────────────────────────────────────────────────────

async function parseFile(content, filePath, fileType) {
  try {
    if (fileType === "sql") return { results: parseSql(content, filePath), method: "sql_parser" };
    if (fileType === "dbt") {
      if (/\.ya?ml$/i.test(filePath)) {
        parseDbtYaml(content); // informational; no transform mappings
        return { results: [], method: "dbt_parser" };
      }
      return { results: parseDbtModel(content, filePath), method: "dbt_parser" };
    }
    if (fileType === "python" || fileType === "spark") {
      return { results: parsePython(content, filePath), method: "python_parser" };
    }
    if (["csv","json","xml","excel","adf"].includes(fileType)) {
      const llmResults = await llmParseFile(content, filePath, fileType);
      return { results: llmResults, method: "llm" };
    }
    return { results: [], method: "skipped" };
  } catch (err) {
    console.warn(`Parse error [${filePath}]: ${err.message}`);
    return { results: [], method: "skipped", error: err.message };
  }
}

// ── LLM fallback ──────────────────────────────────────────────────────────────

const anthropic = new Anthropic({
  apiKey: config.anthropicApiKey,
  ...(config.anthropicBaseUrl && { baseURL: config.anthropicBaseUrl }),
});

export async function llmParseFile(content, filePath, fileType) {
  const truncated = content.slice(0, 8000); // stay within context budget

  const prompt = [
    `You are a data engineering expert. Analyse the following ${fileType.toUpperCase()} ETL artifact`,
    `(file: ${path.basename(filePath)}) and extract ALL source-to-target table mappings.`,
    "",
    "Return a JSON array (ONLY the JSON, no explanation) with this structure:",
    '[{"sourceTable":"...","sourceSchema":"...","sourceDatabase":"...",' +
    '"targetTable":"...","targetSchema":"...","targetDatabase":"...",' +
    '"transformationType":"insert|merge|full_load|incremental|scd|other",' +
    '"joinConditions":["..."],"filters":"...","businessRules":"...",' +
    '"columns":[{"sourceColumn":"...","targetColumn":"...","expression":"...","type":"direct|derived|calculated|window|aggregation|constant"}]}]',
    "",
    "Rules:",
    "- Return [] if no mappings can be determined.",
    "- Never include credentials, URLs or PATs in the output.",
    "- Use null for unknown fields.",
    "",
    `File content (truncated to 8 000 chars):`,
    "```",
    truncated,
    "```",
  ].join("\n");

  try {
    const response = await anthropic.messages.create({
      model:      config.anthropicModel,
      max_tokens: 2000,
      messages:   [{ role: "user", content: prompt }],
    });

    const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    const jsonStart = text.indexOf("[");
    const jsonEnd   = text.lastIndexOf("]");
    if (jsonStart === -1 || jsonEnd === -1) return [];

    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((m) => m.sourceTable && m.targetTable)
      .map((m) => ({
        targetTable:     m.targetTable,
        targetSchema:    m.targetSchema || null,
        targetDatabase:  m.targetDatabase || null,
        sourceTables:    [{ table: m.sourceTable, schema: m.sourceSchema || null, database: m.sourceDatabase || null, alias: null }],
        columnMappings:  (m.columns || []).map((c) => ({
          sourceColumn: c.sourceColumn || null,
          targetColumn: c.targetColumn,
          transformationExpression: c.expression || null,
          transformationType: c.type || "direct",
          isDerived:    (c.type || "") !== "direct",
          isCalculated: ["calculated","aggregation"].includes(c.type || ""),
        })),
        joinConditions:  m.joinConditions || [],
        lookupTables:    [],
        filters:         m.filters || null,
        businessRules:   m.businessRules || null,
        transformationType: m.transformationType || "other",
        windowFunctions: [],
        aggregations:    [],
      }));
  } catch (err) {
    console.warn(`LLM parse failed [${filePath}]: ${err.message}`);
    return [];
  }
}

// ── Count helpers ─────────────────────────────────────────────────────────────

function buildCounts(fileTypes) {
  return fileTypes.reduce(
    (acc, t) => {
      acc.total++;
      if (t === "sql")               acc.sqlFiles++;
      else if (t === "python" || t === "spark") acc.pythonFiles++;
      else if (t === "dbt")          acc.dbtModels++;
      else if (t === "ssis")         acc.ssisPackages++;
      else if (t === "adf")          acc.adfPipelines++;
      else if (t === "stored_procedure") acc.storedProcs++;
      return acc;
    },
    { total: 0, sqlFiles: 0, pythonFiles: 0, dbtModels: 0, ssisPackages: 0, adfPipelines: 0, storedProcs: 0, mappingFiles: 0, sparkJobs: 0 }
  );
}

// ── Main scan orchestrator ────────────────────────────────────────────────────

export async function scanRepository(repositoryId) {
  const repoRow = await repo.getRepository(repositoryId);
  if (!repoRow) throw new Error(`Repository ${repositoryId} not found`);

  const { owner, repo: repoName, pat, branch } = repoRow;

  await repo.updateRepositoryStatus(repositoryId, "scanning", "unknown");
  await repo.updateRepositoryProgress(repositoryId, { phase: "connecting", processed: 0, total: 0 });

  try {
    // 1 — Fetch file tree
    console.log(`GitHub scan starting: ${owner}/${repoName}@${branch}`);
    activityLog.log("repo", `Connecting to GitHub repository ${owner}/${repoName}`, { owner, repo: repoName, branch }, 5);
    const tree = await github.getRepoTree(owner, repoName, branch, pat);
    const files = tree.filter((item) => isSupportedFile(item.path));

    await repo.updateRepositoryStatus(repositoryId, "scanning", "connected");
    await repo.updateRepositoryProgress(repositoryId, { phase: "scanning", processed: 0, total: files.length });
    activityLog.log("repo", `Found ${files.length} supported file(s) in repository`, { total: files.length }, 10);

    const fileTypesSeen = [];
    const activePaths   = [];
    let   mappingCount  = 0;

    // 2 — Process each file
    for (let i = 0; i < files.length; i++) {
      const item     = files[i];
      const fileType = detectFileType(item.path);
      fileTypesSeen.push(fileType);
      activePaths.push(item.path);
      const pct = Math.round(10 + (i / files.length) * 80);
      activityLog.log("repo", `Scanning ${path.basename(item.path)} (${fileType})`, { file: item.path, type: fileType }, pct);

      // Fetch content
      const content = await github.getFileContent(owner, repoName, item.path, branch, pat);
      if (!content) continue;

      const fileHash = sha256(content);

      // Fetch commit info (best-effort)
      let commitInfo = null;
      try { commitInfo = await github.getLastCommit(owner, repoName, item.path, branch, pat); }
      catch (_) {}

      // Upsert file record
      const fileId = await repo.upsertRepositoryFile({
        repositoryId,
        filePath:       item.path,
        fileName:       path.basename(item.path),
        fileType,
        fileHash,
        fileSize:       item.size || null,
        lastCommitSha:  commitInfo?.sha || null,
        lastCommitDate: commitInfo?.date || null,
        lastCommitMsg:  commitInfo?.message || null,
      });

      // Remove stale mappings before re-parsing
      await repo.deleteMappingsForFile(fileId);

      // Parse
      const { results, method, error } = await parseFile(content, item.path, fileType);

      if (error) {
        await repo.markFileParseError(fileId, error);
      } else if (results.length) {
        for (const r of results) {
          if (!r.targetTable) continue;

          for (const srcEntry of r.sourceTables) {
            const mappingId = await repo.insertTransformationMapping({
              repositoryId,
              fileId,
              sourceDatabase:     srcEntry.database,
              sourceSchema:       srcEntry.schema,
              sourceTable:        srcEntry.table,
              targetDatabase:     r.targetDatabase,
              targetSchema:       r.targetSchema,
              targetTable:        r.targetTable,
              transformationType: r.transformationType,
              joinConditions:     r.joinConditions,
              lookupTables:       r.lookupTables,
              filters:            r.filters,
              businessRules:      r.businessRules,
            });

            if (r.columnMappings?.length) {
              await repo.insertColumnTransformations(mappingId, r.columnMappings);
            }
          }

          // Handle case where targetTable has no explicit source
          if (!r.sourceTables.length) {
            await repo.insertTransformationMapping({
              repositoryId, fileId,
              sourceTable:        "unknown",
              targetTable:        r.targetTable,
              targetDatabase:     r.targetDatabase,
              targetSchema:       r.targetSchema,
              transformationType: r.transformationType,
              joinConditions:     [],
              lookupTables:       [],
              filters:            r.filters,
            });
          }
        }
        mappingCount++;
        await repo.markFileParsed(fileId, method);
      } else {
        await repo.markFileParsed(fileId, "no_mappings");
      }

      await repo.updateRepositoryProgress(repositoryId, { phase: "scanning", processed: i + 1, total: files.length });
    }

    // 3 — Mark deleted files
    await repo.markFilesInactive(repositoryId, activePaths);

    // 4 — Final counts
    const counts = buildCounts(fileTypesSeen);
    counts.mappingFiles = mappingCount;

    await repo.updateRepositoryAfterScan(repositoryId, {
      lastScanned:  new Date(),
      totalFiles:   counts.total,
      mappingFiles: counts.mappingFiles,
      sqlFiles:     counts.sqlFiles,
      pythonFiles:  counts.pythonFiles,
      dbtModels:    counts.dbtModels,
      sparkJobs:    counts.sparkJobs,
      storedProcs:  counts.storedProcs,
      ssisPackages: counts.ssisPackages,
      adfPipelines: counts.adfPipelines,
    });

    activityLog.log("success", `Repository scan complete — ${counts.total} file(s) scanned, ${counts.mappingFiles} with mappings`, { ...counts }, 100);
    activityLog.completeRun({ files: counts.total, mappings: counts.mappingFiles, sql: counts.sqlFiles, python: counts.pythonFiles, dbt: counts.dbtModels });
    console.log(`GitHub scan complete: ${owner}/${repoName} — ${counts.total} files, ${counts.mappingFiles} with mappings`);
  } catch (err) {
    activityLog.log("error", `Repository scan failed: ${err.message}`);
    activityLog.failRun(err, "Check the GitHub PAT has repo read access and the branch name is correct.");
    console.error(`GitHub scan failed [${repositoryId}]: ${err.message}`);
    await repo.updateRepositoryStatus(repositoryId, "failed", "failed");
    throw err;
  }
}
