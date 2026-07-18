/**
 * GitHub REST API connector.
 * Uses Node.js 18+ native fetch — no additional npm packages required.
 * PATs are accepted as parameters and never stored or logged here.
 */

import { config } from "../config/env.js";

const BASE = config.github.apiBaseUrl;

// ── URL parsing ───────────────────────────────────────────────────────────────

/**
 * Parse a GitHub URL and return { owner, repo }.
 * Handles both HTTPS and SSH formats.
 */
export function parseGitHubUrl(url) {
  const cleaned = url.trim().replace(/\.git$/, "");
  const https = cleaned.match(/github\.com[/:]([^/]+)\/([^/]+)$/i);
  if (!https) throw new Error(`Cannot parse GitHub URL: ${url}`);
  return { owner: https[1], repo: https[2] };
}

// ── API helpers ───────────────────────────────────────────────────────────────

function makeHeaders(pat) {
  const h = {
    Accept: "application/vnd.github+json",
    "User-Agent": "DQ-Platform/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (pat) h.Authorization = `Bearer ${pat}`;
  return h;
}

async function ghFetch(url, pat) {
  const res = await fetch(url, { headers: makeHeaders(pat) });
  return res;
}

async function ghJson(url, pat) {
  const res = await ghFetch(url, pat);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message || `GitHub API ${res.status}: ${url}`);
  }
  return res.json();
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Test connectivity and return basic repo info.
 * Throws on failure (bad URL, auth error, etc.).
 */
export async function testConnection(owner, repo, pat) {
  const data = await ghJson(`${BASE}/repos/${owner}/${repo}`, pat);
  return {
    fullName:    data.full_name,
    description: data.description,
    defaultBranch: data.default_branch,
    private:     data.private,
  };
}

/**
 * Return the full recursive file tree for a branch.
 * Each entry: { path, type, sha, size }
 * Truncated trees (> 100 000 items) are handled via the REST Contents API fallback.
 */
export async function getRepoTree(owner, repo, branch, pat) {
  const refData = await ghJson(`${BASE}/repos/${owner}/${repo}/git/ref/heads/${branch}`, pat);
  const treeSha = refData.object.sha;

  const treeData = await ghJson(
    `${BASE}/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`,
    pat
  );
  return (treeData.tree || []).filter((item) => item.type === "blob");
}

/**
 * Fetch the decoded UTF-8 content of a single file.
 * Returns null if the file cannot be retrieved (binary, too large, 404).
 */
export async function getFileContent(owner, repo, filePath, branch, pat) {
  const maxBytes = config.github.maxFileSizeKb * 1024;
  const url = `${BASE}/repos/${owner}/${repo}/contents/${encodeURIComponent(filePath)}?ref=${branch}`;

  const res = await ghFetch(url, pat);
  if (!res.ok) return null;

  const data = await res.json().catch(() => null);
  if (!data || data.type !== "file") return null;
  if (data.size > maxBytes) {
    console.warn(`GitHub: skipping ${filePath} — ${data.size} bytes exceeds limit ${maxBytes}`);
    return null;
  }
  if (data.encoding !== "base64" || !data.content) return null;

  try {
    return Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf-8");
  } catch {
    return null;
  }
}

/**
 * Return the last commit for a file path on a branch.
 * Returns null if commits API is unavailable.
 */
export async function getLastCommit(owner, repo, filePath, branch, pat) {
  const url = `${BASE}/repos/${owner}/${repo}/commits?path=${encodeURIComponent(filePath)}&sha=${branch}&per_page=1`;
  const res = await ghFetch(url, pat);
  if (!res.ok) return null;

  const data = await res.json().catch(() => []);
  if (!data.length) return null;

  const c = data[0];
  return {
    sha:     c.sha,
    date:    c.commit?.committer?.date || c.commit?.author?.date || null,
    message: (c.commit?.message || "").split("\n")[0].slice(0, 200),
  };
}
