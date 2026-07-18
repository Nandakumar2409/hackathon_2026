/**
 * Transformation Metadata Service — runtime query layer
 *
 * All user-facing queries go through this service.
 * NEVER touches GitHub at runtime — everything is served from PostgreSQL.
 *
 * This service is also the integration point for the LLM: when the chat
 * controller asks for transformation context, it calls these functions
 * to enrich the system prompt with pre-stored metadata.
 */

import * as githubRepo from "../repositories/github.repository.js";

// ── Table-level queries ───────────────────────────────────────────────────────

/**
 * Find all transformation mappings where target_table matches tableName.
 * Returns an enriched result set including repository and file info.
 */
export async function getMappingsForTargetTable(tableName) {
  if (!tableName) return [];
  return githubRepo.findMappingsByTargetTable(tableName);
}

/**
 * Find all transformation mappings where source_table matches tableName.
 */
export async function getMappingsFromSourceTable(tableName) {
  if (!tableName) return [];
  return githubRepo.findMappingsBySourceTable(tableName);
}

/**
 * Return column-level transformation details for a given target table + column.
 */
export async function getColumnTransformation(targetTable, targetColumn) {
  if (!targetTable || !targetColumn) return [];
  return githubRepo.findColumnTransformation(targetTable, targetColumn);
}

/**
 * Find the repository file that defines a given target table.
 */
export async function getRepositoryFileForTable(tableName) {
  if (!tableName) return null;
  const mappings = await githubRepo.findMappingsByTargetTable(tableName);
  if (!mappings.length) return null;
  // Return unique file info from the first match
  const { file_path, file_name, file_type, repo_name, repo_url, last_commit_date, last_commit_msg } = mappings[0];
  return { file_path, file_name, file_type, repo_name, repo_url, last_commit_date, last_commit_msg };
}

// ── Mapping detail ────────────────────────────────────────────────────────────

export async function getMappingDetail(mappingId) {
  const mapping = await githubRepo.getMappingById(mappingId);
  if (!mapping) return null;
  const columns = await githubRepo.getColumnsByMappingId(mappingId);
  return { ...mapping, columns };
}

// ── File explorer queries ─────────────────────────────────────────────────────

export async function getFileDetail(fileId) {
  const file = await githubRepo.getFileById(fileId);
  if (!file) return null;
  const mappings = await githubRepo.getMappingsByFileId(fileId);

  // Enrich each mapping with its column transformations
  const enriched = await Promise.all(
    mappings.map(async (m) => {
      const columns = await githubRepo.getColumnsByMappingId(m.id);
      return { ...m, columns };
    })
  );
  return { ...file, mappings: enriched };
}

// ── Repository statistics ─────────────────────────────────────────────────────

export async function getRepositoryStats(repositoryId) {
  const repoRow = await githubRepo.getRepositoryPublic(repositoryId);
  if (!repoRow) return null;

  const files    = await githubRepo.listFiles(repositoryId, { activeOnly: true });
  const parsed   = files.filter((f) => f.parsed).length;
  const errors   = files.filter((f) => f.parse_error).length;

  const typeCounts = files.reduce((acc, f) => {
    acc[f.file_type] = (acc[f.file_type] || 0) + 1;
    return acc;
  }, {});

  return {
    repository: repoRow,
    totalFiles:   files.length,
    parsedFiles:  parsed,
    errorFiles:   errors,
    typeCounts,
  };
}

// ── Search ────────────────────────────────────────────────────────────────────

/**
 * Search transformation mappings by table name keyword.
 * Used by the chat controller to build context for the LLM.
 */
export async function searchMappings(keyword) {
  if (!keyword) return [];
  const [byTarget, bySource] = await Promise.all([
    githubRepo.findMappingsByTargetTable(keyword),
    githubRepo.findMappingsBySourceTable(keyword),
  ]);
  // Deduplicate by mapping id
  const seen = new Set();
  return [...byTarget, ...bySource].filter((m) => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
}

// ── Transformation SQL template helpers ──────────────────────────────────────

export async function findTransformationTemplate(validationType, databaseType, transformationLogic) {
  return githubRepo.findTransformationTemplate(validationType, databaseType, transformationLogic);
}

export async function storeTransformationTemplate(opts) {
  return githubRepo.upsertTransformationTemplate(opts);
}

export async function incrementTemplateUsage(id) {
  return githubRepo.incrementTemplateUsage(id);
}
