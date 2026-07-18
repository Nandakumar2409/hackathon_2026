/**
 * GitHub Discovery Controller
 *
 * Scan and refresh operations use the fire-and-forget pattern:
 *   → respond 202 immediately
 *   → continue the operation asynchronously
 *
 * PATs are NEVER returned in any response — the repository layer masks them.
 */

import * as githubRepo from "../repositories/github.repository.js";
import * as scanner    from "../services/github-scanner.service.js";
import * as refreshSvc from "../services/github-refresh.service.js";
import * as metaSvc    from "../services/transformation-metadata.service.js";
import * as ghConnector from "../connectors/github.connector.js";

// ── Repository management ─────────────────────────────────────────────────────

export async function listRepositories(_req, res) {
  const repos = await githubRepo.listRepositories();
  res.json({ data: repos });
}

export async function getRepository(req, res) {
  const repoRow = await githubRepo.getRepositoryPublic(Number(req.params.id));
  if (!repoRow) return res.status(404).json({ error: "Repository not found." });
  res.json({ data: repoRow });
}

export async function saveRepository(req, res) {
  const { repoName, repoUrl, branch, pat } = req.body;
  if (!repoUrl) return res.status(400).json({ error: "repoUrl is required." });

  let owner, repo;
  try {
    ({ owner, repo } = ghConnector.parseGitHubUrl(repoUrl));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const id = await githubRepo.upsertRepository({
    repoName: repoName || `${owner}/${repo}`,
    repoUrl,
    branch:   branch || "main",
    pat:      pat || null,
    owner,
    repo,
  });

  res.json({ data: { id, message: "Repository configuration saved." } });
}

export async function testRepositoryConnection(req, res) {
  const repoRow = await githubRepo.getRepository(Number(req.params.id));
  if (!repoRow) return res.status(404).json({ error: "Repository not found." });

  try {
    const info = await ghConnector.testConnection(repoRow.owner, repoRow.repo, repoRow.pat);
    await githubRepo.updateRepositoryStatus(repoRow.id, "idle", "connected");
    res.json({ data: { connected: true, ...info } });
  } catch (err) {
    await githubRepo.updateRepositoryStatus(repoRow.id, "idle", "failed");
    res.json({ data: { connected: false, error: err.message } });
  }
}

export async function deleteRepository(req, res, next) {
  try {
    await githubRepo.deleteRepository(Number(req.params.id));
    res.json({ message: "Repository deleted." });
  } catch (err) { next(err); }
}

// ── Scan & Refresh (fire-and-forget) ─────────────────────────────────────────

export async function triggerScan(req, res) {
  const id = Number(req.params.id);
  const repoRow = await githubRepo.getRepository(id);
  if (!repoRow) return res.status(404).json({ error: "Repository not found." });

  res.json({ message: `Repository scan initiated for ${repoRow.repo_name}.` });

  scanner.scanRepository(id).catch((err) =>
    console.error(`Background scan error [${id}]:`, err.message)
  );
}

export async function triggerRefresh(req, res) {
  const id = Number(req.params.id);
  const repoRow = await githubRepo.getRepository(id);
  if (!repoRow) return res.status(404).json({ error: "Repository not found." });

  res.json({ message: `Repository refresh initiated for ${repoRow.repo_name}.` });

  refreshSvc.refreshRepository(id).catch((err) =>
    console.error(`Background refresh error [${id}]:`, err.message)
  );
}

// ── File explorer ─────────────────────────────────────────────────────────────

export async function listFiles(req, res) {
  const { id } = req.params;
  const { fileType, search } = req.query;
  const files = await githubRepo.listFiles(Number(id), { fileType, search });
  res.json({ data: files });
}

export async function getFileDetail(req, res) {
  const detail = await metaSvc.getFileDetail(Number(req.params.fileId));
  if (!detail) return res.status(404).json({ error: "File not found." });
  res.json({ data: detail });
}

// ── Transformation mappings ───────────────────────────────────────────────────

export async function getMappings(req, res) {
  const { sourceTable, targetTable } = req.query;
  let mappings = [];
  if (targetTable)      mappings = await metaSvc.getMappingsForTargetTable(targetTable);
  else if (sourceTable) mappings = await metaSvc.getMappingsFromSourceTable(sourceTable);
  else {
    return res.status(400).json({ error: "Provide sourceTable or targetTable query parameter." });
  }
  res.json({ data: mappings });
}

export async function getMappingDetail(req, res) {
  const detail = await metaSvc.getMappingDetail(Number(req.params.mappingId));
  if (!detail) return res.status(404).json({ error: "Mapping not found." });
  res.json({ data: detail });
}

export async function getColumnTransformations(req, res) {
  const { targetTable, targetColumn } = req.query;
  if (!targetTable || !targetColumn) {
    return res.status(400).json({ error: "targetTable and targetColumn are required." });
  }
  const cols = await metaSvc.getColumnTransformation(targetTable, targetColumn);
  res.json({ data: cols });
}

export async function searchMappings(req, res) {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: "q (search keyword) is required." });
  const results = await metaSvc.searchMappings(q);
  res.json({ data: results });
}

// ── Transformation SQL templates ──────────────────────────────────────────────

export async function listTransformationTemplates(req, res) {
  const { validationType, databaseType, activeOnly } = req.query;
  const templates = await githubRepo.listTransformationTemplates({
    validationType:  validationType  || undefined,
    databaseType:    databaseType    || undefined,
    activeOnly:      activeOnly !== "false",
  });
  res.json({ data: templates });
}

export async function getTransformationTemplateStats(_req, res) {
  const stats = await githubRepo.getTransformationTemplateStats();
  res.json({ data: stats });
}
