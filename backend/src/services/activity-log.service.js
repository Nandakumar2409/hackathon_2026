/**
 * Centralized Activity Log Service
 *
 * Uses AsyncLocalStorage to propagate a run ID through async call chains
 * without explicit parameter threading.  Backend modules call log() and the
 * service automatically routes the entry to the correct run.
 *
 * SSE streaming is handled by activity.routes.js; this module manages state.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID }         from "node:crypto";
import { EventEmitter }       from "node:events";

const asyncStorage = new AsyncLocalStorage();

// ── Run store ─────────────────────────────────────────────────────────────────

const MAX_RUNS = 100;
const _runs   = new Map();  // runId → RunState
const _order  = [];          // insertion order for LRU eviction

function _evict() {
  while (_order.length > MAX_RUNS) {
    const oldest = _order.shift();
    const run    = _runs.get(oldest);
    if (run) run.emitter.removeAllListeners();
    _runs.delete(oldest);
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Create a new activity run.
 * @param {string}      operationName   Human-readable name shown in the modal header.
 * @param {string|null} explicitRunId   Use this exact ID instead of generating one.
 *                                      Pass the X-Activity-Run-Id header value so that
 *                                      AsyncLocalStorage and the run Map share the same key.
 * @returns {string}  runId
 */
export function createRun(operationName, explicitRunId = null) {
  const runId = explicitRunId || randomUUID();
  const emitter = new EventEmitter();
  emitter.setMaxListeners(30);

  _runs.set(runId, {
    runId,
    operationName,
    startTime: Date.now(),
    status:    "running",   // "running" | "completed" | "failed"
    entries:   [],
    stepNum:   0,
    summary:   null,
    errorInfo: null,
    emitter,
  });
  _order.push(runId);
  _evict();
  return runId;
}

/** Return a run by ID (or null). */
export function getRun(runId) {
  return _runs.get(runId) || null;
}

/** Return the last `limit` runs in reverse-chronological order. */
export function getRecentRuns(limit = 30) {
  return _order
    .slice(-limit)
    .reverse()
    .map((id) => {
      const r = _runs.get(id);
      if (!r) return null;
      return {
        runId:         r.runId,
        operationName: r.operationName,
        status:        r.status,
        startTime:     r.startTime,
        endTime:       r.endTime || null,
        totalMs:       r.endTime ? r.endTime - r.startTime : null,
        entryCount:    r.entries.length,
      };
    })
    .filter(Boolean);
}

/**
 * Run `fn` with the given runId bound in AsyncLocalStorage.
 * Use this for fire-and-forget operations where the run continues after the HTTP response.
 */
export function runInContext(runId, fn) {
  return asyncStorage.run(runId, fn);
}

/** Return the runId of the current async context (or undefined). */
export function currentRunId() {
  return asyncStorage.getStore();
}

/**
 * Append a log entry to the current run.
 *
 * @param {"info"|"success"|"warning"|"error"|"ai"|"db"|"repo"|"cache"} level
 * @param {string}      message   Plain-English description for business users.
 * @param {object|null} detail    Optional key-value map shown in the expandable detail pane.
 * @param {number|null} progress  Optional 0-100 progress percentage.
 */
export function log(level, message, detail = null, progress = null) {
  const runId = asyncStorage.getStore();
  if (!runId) return;
  const run = _runs.get(runId);
  if (!run || run.status !== "running") return;

  const prev = run.entries[run.entries.length - 1];
  const now  = Date.now();
  const duration = prev ? now - prev._ts : null;

  run.stepNum++;
  const entry = {
    id:        run.stepNum,
    timestamp: new Date(now).toISOString(),
    level,
    message,
    detail,
    progress,
    duration,
    _ts: now,     // internal — not sent to client
  };
  run.entries.push(entry);

  // Strip internal field before emitting to SSE subscribers
  const { _ts, ...clientEntry } = entry;
  run.emitter.emit("entry", clientEntry);
}

/**
 * Mark the current run as completed and broadcast the summary.
 * @param {object} summary  Key-value pairs shown in the completion panel.
 */
export function completeRun(summary = {}) {
  const runId = asyncStorage.getStore();
  if (!runId) return;
  _finishRun(runId, "completed", { ...summary }, null);
}

/**
 * Mark the current run as failed and broadcast error info.
 * @param {Error|string} error
 * @param {string|null}  suggestion  Plain-English corrective action.
 */
export function failRun(error, suggestion = null) {
  const runId = asyncStorage.getStore();
  if (!runId) return;
  _finishRun(runId, "failed", null, {
    message:    error?.message || String(error),
    suggestion: suggestion || "Check the server logs for more details.",
    code:       error?.code   || null,
  });
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function _finishRun(runId, status, summary, errorInfo) {
  const run = _runs.get(runId);
  if (!run || run.status !== "running") return;

  run.status    = status;
  run.endTime   = Date.now();
  run.summary   = summary;
  run.errorInfo = errorInfo;

  const payload = {
    runId,
    operationName: run.operationName,
    status,
    startTime: run.startTime,
    endTime:   run.endTime,
    totalMs:   run.endTime - run.startTime,
    summary,
    errorInfo,
  };

  const event = status === "completed" ? "complete" : "fail";
  run.emitter.emit(event, payload);

  // Clean up listeners after SSE clients have had time to receive the final event
  setTimeout(() => run.emitter.removeAllListeners(), 60_000);
}
