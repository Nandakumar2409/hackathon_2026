/**
 * GitHub Repository Refresh Service
 *
 * Incremental refresh: only processes files whose hash has changed
 * since the last scan.  Mirrors the Metadata Discovery refresh pattern.
 *
 * Steps:
 *  1. Fetch current file tree from GitHub
 *  2. Compare each file's SHA-256 hash against the stored hash
 *  3. Process only new / modified files
 *  4. Delete mappings for changed files before re-parsing
 *  5. Mark files absent from the tree as inactive (soft-delete)
 *  6. Update last_refreshed timestamp
 */

import { createHash } from "node:crypto";
import path from "node:path";
import * as github from "../connectors/github.connector.js";
import * as repo   from "../repositories/github.repository.js";
import { isSupportedFile, detectFileType } from "./github-scanner.service.js";
import { parseSql }    from "../parsers/sql-parser.js";
import { parsePython } from "../parsers/python-parser.js";
import { parseDbtModel, parseDbtYaml } from "../parsers/dbt-parser.js";

function sha256(content) {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

async function parseFile(content, filePath, fileType) {
  try {
    if (fileType === "sql") return { results: parseSql(content, filePath), method: "sql_parser" };
    if (fileType === "dbt") {
      if (/\.ya?ml$/i.test(filePath)) return { results: [], method: "dbt_parser" };
      return { results: parseDbtModel(content, filePath), method: "dbt_parser" };
    }
    if (fileType === "python" || fileType === "spark") {
      return { results: parsePython(content, filePath), method: "python_parser" };
    }
    return { results: [], method: "skipped" };
  } catch (err) {
    return { results: [], method: "skipped", error: err.message };
  }
}

async function storeMappings(repositoryId, fileId, results) {
  for (const r of results) {
    if (!r.targetTable) continue;
    const sources = r.sourceTables.length
      ? r.sourceTables
      : [{ table: "unknown", schema: null, database: null, alias: null }];

    for (const src of sources) {
      const mappingId = await repo.insertTransformationMapping({
        repositoryId, fileId,
        sourceDatabase:     src.database,
        sourceSchema:       src.schema,
        sourceTable:        src.table,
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
  }
}

export async function refreshRepository(repositoryId) {
  const repoRow = await repo.getRepository(repositoryId);
  if (!repoRow) throw new Error(`Repository ${repositoryId} not found`);

  const { owner, repo: repoName, pat, branch } = repoRow;

  await repo.updateRepositoryStatus(repositoryId, "refreshing");
  await repo.updateRepositoryProgress(repositoryId, { phase: "fetching", processed: 0, total: 0, newFiles: 0, modifiedFiles: 0, deletedFiles: 0 });

  try {
    const tree  = await github.getRepoTree(owner, repoName, branch, pat);
    const files = tree.filter((item) => isSupportedFile(item.path));

    const activePaths = [];
    let newFiles = 0, modifiedFiles = 0;

    await repo.updateRepositoryProgress(repositoryId, { phase: "comparing", processed: 0, total: files.length, newFiles: 0, modifiedFiles: 0 });

    for (let i = 0; i < files.length; i++) {
      const item     = files[i];
      const fileType = detectFileType(item.path);
      activePaths.push(item.path);

      // Check existing record
      const existing = await repo.getFileByPath(repositoryId, item.path);

      // Fetch content
      const content = await github.getFileContent(owner, repoName, item.path, branch, pat);
      if (!content) continue;

      const newHash = sha256(content);

      const isNew      = !existing;
      const isModified = existing && existing.file_hash !== newHash;

      if (!isNew && !isModified) continue; // unchanged — skip

      if (isNew)      newFiles++;
      if (isModified) modifiedFiles++;

      // Commit info (best-effort)
      let commitInfo = null;
      try { commitInfo = await github.getLastCommit(owner, repoName, item.path, branch, pat); }
      catch (_) {}

      const fileId = await repo.upsertRepositoryFile({
        repositoryId,
        filePath:       item.path,
        fileName:       path.basename(item.path),
        fileType,
        fileHash:       newHash,
        fileSize:       item.size || null,
        lastCommitSha:  commitInfo?.sha || null,
        lastCommitDate: commitInfo?.date || null,
        lastCommitMsg:  commitInfo?.message || null,
      });

      // Remove stale mappings
      await repo.deleteMappingsForFile(fileId);

      // Re-parse
      const { results, method, error } = await parseFile(content, item.path, fileType);

      if (error) {
        await repo.markFileParseError(fileId, error);
      } else if (results.length) {
        await storeMappings(repositoryId, fileId, results);
        await repo.markFileParsed(fileId, method);
      } else {
        await repo.markFileParsed(fileId, "no_mappings");
      }

      await repo.updateRepositoryProgress(repositoryId, { phase: "refreshing", processed: i + 1, total: files.length, newFiles, modifiedFiles });
    }

    // Mark deleted files inactive
    const beforeInactive = await repo.listFiles(repositoryId, { activeOnly: false });
    const deletedCount = beforeInactive.filter((f) => !activePaths.includes(f.file_path) && f.active_flag).length;
    await repo.markFilesInactive(repositoryId, activePaths);

    await repo.updateRepositoryAfterRefresh(repositoryId, new Date());
    await repo.updateRepositoryStatus(repositoryId, "idle", "connected");

    console.log(`GitHub refresh complete: ${owner}/${repoName} — new=${newFiles} modified=${modifiedFiles} deleted=${deletedCount}`);
    return { newFiles, modifiedFiles, deletedFiles: deletedCount };
  } catch (err) {
    console.error(`GitHub refresh failed [${repositoryId}]: ${err.message}`);
    await repo.updateRepositoryStatus(repositoryId, "failed");
    throw err;
  }
}
