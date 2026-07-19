/**
 * Run Context Middleware
 *
 * Reads the X-Activity-Run-Id request header and wraps the remainder of the
 * request pipeline inside AsyncLocalStorage so any service that calls
 * activityLog.log() automatically routes to the correct run.
 *
 * Requests without the header pass through unchanged — no run is created here;
 * the frontend pre-generates the UUID and creates the run via the scan/chat
 * trigger endpoints.
 */

import { runInContext } from "../services/activity-log.service.js";

export function runContextMiddleware(req, _res, next) {
  const runId = req.headers["x-activity-run-id"];
  if (runId) {
    runInContext(runId, () => next());
  } else {
    next();
  }
}
