/**
 * File Source Service
 *
 * Detects whether a transformation mapping's source_database field points to
 * a file (CSV, Excel, JSON, Parquet) rather than a database, and fetches the
 * raw file content as a Buffer from the appropriate location:
 *
 *   github_relative  – relative path within the already-scanned Git repo
 *   github_url       – absolute https://github.com/... or raw.githubusercontent.com URL
 *   sharepoint       – SharePoint Online file (Microsoft Graph API, client-credentials OAuth)
 *   local            – Windows/Unix local or network file path
 *
 * Returns null (not throws) when the source cannot be reached — callers should
 * treat a null result as "type could not be resolved from file".
 */

import fs              from "node:fs/promises";
import { config }      from "../config/env.js";
import * as githubRepo from "../repositories/github.repository.js";

// ── Source type detection ─────────────────────────────────────────────────────

const FILE_EXT_RE = /\.(csv|tsv|xlsx?|json|jsonl|parquet)$/i;

/**
 * Inspect the source_database string and return the source type, or null if it
 * looks like a regular database name (not a file reference).
 *
 * @param {string} sourceDatabase
 * @returns {'sharepoint'|'github_url'|'github_relative'|'local'|null}
 */
export function detectFileSourceType(sourceDatabase) {
  if (!sourceDatabase) return null;
  const s     = sourceDatabase.trim();
  const lower = s.toLowerCase();

  // SharePoint Online
  if (
    lower.includes("sharepoint.com") ||
    (lower.startsWith("https://") && lower.includes("/sites/"))
  ) {
    return "sharepoint";
  }

  // Absolute GitHub URL
  if (
    lower.startsWith("https://github.com") ||
    lower.startsWith("https://raw.githubusercontent.com")
  ) {
    return "github_url";
  }

  // Relative path within the scanned repo (no protocol, has file extension)
  if (!s.includes("://") && FILE_EXT_RE.test(s)) {
    return "github_relative";
  }

  // Windows drive letter  (C:\...)  or UNC path  (\\server\share\...)
  if (/^[a-zA-Z]:[\\\/]/i.test(s) || s.startsWith("\\\\")) {
    return "local";
  }
  // POSIX absolute path starting with /
  if (s.startsWith("/") && !s.startsWith("//")) {
    return "local";
  }

  return null;
}

// ── Public fetcher ────────────────────────────────────────────────────────────

/**
 * Fetch file content as a Buffer.
 *
 * @param {string} location       – value from transformation_mappings.source_database
 * @param {string} sourceType     – result of detectFileSourceType(location)
 * @param {string|null} repositoryId  – repositories.id (used for GitHub relative paths)
 * @returns {Promise<Buffer|null>}
 */
export async function fetchFileBuffer(location, sourceType, repositoryId) {
  try {
    switch (sourceType) {
      case "github_url":      return await _fetchGitHubUrl(location, repositoryId);
      case "github_relative": return await _fetchGitHubRelative(location, repositoryId);
      case "sharepoint":      return await _fetchSharePoint(location);
      case "local":           return await _fetchLocal(location);
      default:                return null;
    }
  } catch (err) {
    console.warn(`[file-source] Could not fetch "${location}" (${sourceType}):`, err.message);
    return null;
  }
}

// ── GitHub helpers ────────────────────────────────────────────────────────────

async function _getGitHubToken(repositoryId) {
  if (!repositoryId) return null;
  try {
    const row = await githubRepo.getRepository(repositoryId);
    return row?.pat || null;
  } catch {
    return null;
  }
}

/** Fetch a file from an absolute GitHub / raw.githubusercontent URL. */
async function _fetchGitHubUrl(url, repositoryId) {
  const token   = await _getGitHubToken(repositoryId);
  const headers = token ? { Authorization: `token ${token}` } : {};

  // Convert github.com blob URL → raw.githubusercontent URL if needed
  let rawUrl = url;
  if (url.includes("github.com") && !url.includes("raw.githubusercontent.com")) {
    rawUrl = url
      .replace("https://github.com/", "https://raw.githubusercontent.com/")
      .replace("/blob/", "/");
  }

  const res = await fetch(rawUrl, { headers });
  if (!res.ok) throw new Error(`GitHub fetch failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Fetch a file using a relative path within the configured Git repository.
 * Uses the GitHub Contents API: GET /repos/{owner}/{repo}/contents/{path}
 */
async function _fetchGitHubRelative(filePath, repositoryId) {
  if (!repositoryId) {
    throw new Error("repository_id is required to resolve a relative GitHub file path");
  }

  const repo = await githubRepo.getRepository(repositoryId);
  if (!repo) throw new Error(`Repository ${repositoryId} not found`);

  const { pat, owner, repo: repoName, branch = "main" } = repo;
  const base    = config.github.apiBaseUrl || "https://api.github.com";
  const apiUrl  = `${base}/repos/${owner}/${repoName}/contents/${encodeURIComponent(filePath)}?ref=${branch}`;
  const headers = { Accept: "application/vnd.github+json" };
  if (pat) headers.Authorization = `token ${pat}`;

  const res = await fetch(apiUrl, { headers });
  if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status} for "${filePath}"`);

  const data = await res.json();

  // Small files: content field is base64-encoded
  if (data.content) {
    return Buffer.from(data.content.replace(/\n/g, ""), "base64");
  }

  // Large files: follow download_url
  if (data.download_url) {
    const dlHeaders = pat ? { Authorization: `token ${pat}` } : {};
    const dlRes = await fetch(data.download_url, { headers: dlHeaders });
    if (!dlRes.ok) throw new Error(`Download URL returned HTTP ${dlRes.status}`);
    return Buffer.from(await dlRes.arrayBuffer());
  }

  throw new Error(`GitHub API response has no content or download_url for "${filePath}"`);
}

// ── SharePoint helpers ────────────────────────────────────────────────────────

let _spToken       = null;
let _spTokenExpiry = 0;

async function _getSharePointToken() {
  // Return cached token if still valid (>60 s buffer)
  if (_spToken && Date.now() < _spTokenExpiry - 60_000) return _spToken;

  const { tenantId, clientId, clientSecret } = config.sharepoint || {};
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error(
      "SharePoint credentials not configured — set SHAREPOINT_TENANT_ID, " +
      "SHAREPOINT_CLIENT_ID, and SHAREPOINT_CLIENT_SECRET in backend/.env"
    );
  }

  const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    grant_type:    "client_credentials",
    client_id:     clientId,
    client_secret: clientSecret,
    scope:         "https://graph.microsoft.com/.default",
  });

  const res  = await fetch(tokenUrl, { method: "POST", body });
  if (!res.ok) throw new Error(`SharePoint OAuth failed: HTTP ${res.status}`);
  const data = await res.json();

  _spToken       = data.access_token;
  _spTokenExpiry = Date.now() + (data.expires_in || 3600) * 1000;
  return _spToken;
}

/**
 * Download a file from SharePoint Online using the Microsoft Graph API.
 *
 * Accepts standard SharePoint web URLs:
 *   https://tenant.sharepoint.com/sites/SiteName/Shared Documents/folder/file.xlsx
 *
 * Converts them to the Graph API drive-item download endpoint.
 */
async function _fetchSharePoint(url) {
  const token = await _getSharePointToken();

  let parsed;
  try { parsed = new URL(url); }
  catch { throw new Error(`Invalid SharePoint URL: ${url}`); }

  const host     = parsed.hostname;          // e.g. company.sharepoint.com
  const pathname = parsed.pathname;          // e.g. /sites/Finance/Shared Documents/mapping.xlsx

  // Graph API: GET /v1.0/sites/{host}:{path}:/content  (server-relative item by path)
  const graphUrl =
    `https://graph.microsoft.com/v1.0/sites/${host}:` +
    `${pathname}:/content`;

  const res = await fetch(graphUrl, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "follow",
  });

  if (!res.ok) {
    throw new Error(`SharePoint Graph API download failed: HTTP ${res.status} — ${graphUrl}`);
  }

  return Buffer.from(await res.arrayBuffer());
}

// ── Local / network drive helper ──────────────────────────────────────────────

async function _fetchLocal(filePath) {
  return fs.readFile(filePath);
}
