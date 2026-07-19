/**
 * Activity Log Routes
 *
 * GET /api/activity/stream/:runId  — SSE stream for a single run
 * GET /api/activity/runs           — history list (last 30)
 * GET /api/activity/runs/:runId    — full detail for one run
 */

import { Router } from "express";
import * as activityLog from "../services/activity-log.service.js";

export const activityRouter = Router();

// ── SSE stream ────────────────────────────────────────────────────────────────

activityRouter.get("/stream/:runId", (req, res) => {
  const { runId } = req.params;
  const run = activityLog.getRun(runId);

  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // disable nginx buffering
  res.flushHeaders();

  function send(eventName, data) {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  // No run found — send a one-shot error event and close
  if (!run) {
    send("error", { message: "Run not found." });
    res.end();
    return;
  }

  // Replay all buffered entries so late-joining clients catch up
  for (const entry of run.entries) {
    const { _ts, ...clientEntry } = entry;   // strip internal field
    send("entry", clientEntry);
  }

  // If the run already finished, send the terminal event and close
  if (run.status !== "running") {
    send(run.status === "completed" ? "complete" : "fail", {
      runId:         run.runId,
      operationName: run.operationName,
      status:        run.status,
      startTime:     run.startTime,
      endTime:       run.endTime,
      totalMs:       run.endTime - run.startTime,
      summary:       run.summary,
      errorInfo:     run.errorInfo,
    });
    res.end();
    return;
  }

  // Subscribe to live events
  const onEntry = (entry) => send("entry", entry);
  const onComplete = (payload) => { send("complete", payload); res.end(); };
  const onFail    = (payload) => { send("fail",     payload); res.end(); };

  run.emitter.on("entry",    onEntry);
  run.emitter.on("complete", onComplete);
  run.emitter.on("fail",     onFail);

  // Heartbeat keeps the connection alive through proxies / load balancers
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 20_000);

  // Cleanup on client disconnect
  req.on("close", () => {
    clearInterval(heartbeat);
    run.emitter.off("entry",    onEntry);
    run.emitter.off("complete", onComplete);
    run.emitter.off("fail",     onFail);
  });
});

// ── History ───────────────────────────────────────────────────────────────────

activityRouter.get("/runs", (_req, res, next) => {
  try {
    res.json({ data: activityLog.getRecentRuns(30) });
  } catch (err) { next(err); }
});

activityRouter.get("/runs/:runId", (req, res, next) => {
  try {
    const run = activityLog.getRun(req.params.runId);
    if (!run) return res.status(404).json({ error: "Run not found." });

    const { emitter, ...safe } = run;   // never expose the EventEmitter to the client
    const clientEntries = safe.entries.map(({ _ts, ...e }) => e);
    res.json({ data: { ...safe, entries: clientEntries } });
  } catch (err) { next(err); }
});
