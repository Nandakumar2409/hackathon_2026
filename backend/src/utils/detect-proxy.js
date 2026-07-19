/**
 * Auto-detects (and auto-starts) the CodeMie proxy before the server accepts requests.
 *
 * Strategy
 * --------
 * 1. Run `codemie proxy status`.
 *    – If output contains a URL → use it directly.
 *    – If status is "stopped" → run `codemie proxy start` and parse the URL from its output.
 * 2. If the codemie CLI is unavailable, fall back to the ANTHROPIC_BASE_URL env var.
 * 3. If that is also missing or dead, scan localhost listeners via netstat (legacy fallback).
 */

import { execSync } from "node:child_process";

const PROBE_TIMEOUT_MS = 1200;

export async function detectAndSetProxyUrl(apiKey) {
  // ── Step 1: Try the codemie CLI ───────────────────────────────────────────
  const cliUrl = await resolveViaCodemieCli();
  if (cliUrl) {
    process.env.ANTHROPIC_BASE_URL = cliUrl;
    if (await isProxyAlive(cliUrl, apiKey)) {
      console.log(`AI proxy (codemie): ${cliUrl}`);
      return cliUrl;
    }
    console.warn(`codemie proxy reported ${cliUrl} but it is not responding — falling back.`);
  }

  // ── Step 2: Honour the env var if already set ────────────────────────────
  const current = process.env.ANTHROPIC_BASE_URL;
  if (current) {
    if (await isProxyAlive(current, apiKey)) {
      console.log(`AI proxy (from env): ${current}`);
      return current;
    }
    console.warn(`AI proxy ${current} is not responding. Scanning for active proxy…`);
  } else {
    console.log("ANTHROPIC_BASE_URL not set — scanning localhost for active CodeMie proxy…");
  }

  // ── Step 3: Port-scan fallback ───────────────────────────────────────────
  const ports = getLocalhostListeningPorts();
  const serverPort = Number(process.env.PORT || 4001);

  for (const port of ports) {
    if (port === serverPort) continue;
    const url = `http://localhost:${port}`;
    if (await isProxyAlive(url, apiKey)) {
      process.env.ANTHROPIC_BASE_URL = url;
      console.log(`Auto-detected AI proxy at: ${url}`);
      return url;
    }
  }

  console.warn(
    "Could not auto-detect the CodeMie proxy.\n" +
    "  → Ensure the CodeMie proxy is running: codemie proxy start\n" +
    "  → AI chat will not work until the proxy is reachable."
  );
  return null;
}

// ── codemie CLI helpers ───────────────────────────────────────────────────────

/**
 * Runs `codemie proxy status`. If the proxy is stopped, starts it.
 * Returns the proxy URL string or null if the CLI is unavailable.
 */
async function resolveViaCodemieCli() {
  try {
    const status = runCmd("codemie proxy status");
    console.log(`[codemie proxy status]\n${status.trim()}`);

    // Already running — try to extract the URL from the status output
    const urlFromStatus = extractUrl(status);
    if (urlFromStatus) return urlFromStatus;

    // Stopped — start it
    if (/stopped/i.test(status)) {
      console.log("CodeMie proxy is stopped — starting it…");
      const startOut = runCmd("codemie proxy start");
      console.log(`[codemie proxy start]\n${startOut.trim()}`);
      return extractUrl(startOut);
    }

    // Unknown status — try to extract URL anyway
    return extractUrl(status);
  } catch (err) {
    // codemie CLI not found or timed out
    if (/not recognized|not found|ENOENT/i.test(err.message)) {
      console.warn("codemie CLI not found — skipping proxy auto-start.");
    } else {
      console.warn(`codemie proxy check failed: ${err.message}`);
    }
    return null;
  }
}

/** Extracts the first http://... URL from a CLI output string. */
function extractUrl(output) {
  const m = output.match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i);
  return m ? m[0] : null;
}

/** Runs a shell command synchronously and returns stdout as a string. */
function runCmd(cmd) {
  return execSync(cmd, { encoding: "utf8", timeout: 10_000, windowsHide: true });
}

// ── Proxy liveness probe ─────────────────────────────────────────────────────

/**
 * Returns true only when the URL hosts an Anthropic-compatible proxy that
 * accepts our API key. We probe with a deliberately malformed body:
 *   - A real proxy that accepts the key  → JSON error type "invalid_request_error"
 *   - A proxy that rejects the key       → JSON error type "authentication_error"  (skip)
 *   - An unrelated service               → non-JSON or wrong shape               (skip)
 */
async function isProxyAlive(baseUrl, apiKey = "") {
  const url = `${baseUrl.replace(/\/$/, "")}/v1/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: "_probe", max_tokens: 1, messages: [] }),
    });
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) return false;
    const body = await res.json().catch(() => null);
    if (body === null || typeof body.error !== "object") return false;

    // Standard Anthropic / codemie-daemon format: { type:"error", error:{ type:"..." } }
    if (body.type === "error") {
      // Reject if the proxy refuses our key — alive but unusable.
      if (body.error.type === "authentication_error") return false;
      return true;
    }

    // CodeMie session-proxy format: { error:{ message:"...", code:"400" } }
    // A 400 code means the proxy accepted the key and rejected the malformed body — good.
    if (body.error.code === "400" || res.status === 400) return true;

    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ── netstat fallback ─────────────────────────────────────────────────────────

/** Returns sorted list of TCP ports listening on 127.0.0.1 or ::1. */
function getLocalhostListeningPorts() {
  try {
    const out = execSync("netstat -ano", {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    const ports = new Set();
    for (const line of out.split(/\r?\n/)) {
      // Match IPv4 (127.0.0.1:PORT) and IPv6 with or without brackets ([::1]:PORT  or  ::1:PORT)
      const m = line.match(/(?:127\.0\.0\.1|\[?::1\]?):(\d{4,5})\s+.*LISTENING/i);
      if (m) {
        const p = parseInt(m[1], 10);
        if (p >= 1024) ports.add(p);
      }
    }
    return [...ports].sort((a, b) => b - a);
  } catch {
    return [];
  }
}
