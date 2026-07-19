import express from "express";
import cors from "cors";
import { config, missingConfiguration } from "./config/env.js";
import { detectAndSetProxyUrl } from "./utils/detect-proxy.js";
import { initialiseAuditStore } from "./repositories/audit.repository.js";
import { chatRouter }         from "./routes/chat.routes.js";
import { metadataRouter }     from "./routes/metadata.routes.js";
import { sqlTemplateRouter }  from "./routes/sql-template.routes.js";
import { githubRouter }       from "./routes/github.routes.js";
import { dashboardRouter }    from "./routes/dashboard.routes.js";
import { executionRouter }    from "./routes/execution.routes.js";
import { skillRouter }        from "./routes/skill.routes.js";
import { conversationRouter } from "./routes/conversation.routes.js";
import { pgExplorerRouter }   from "./routes/pg-explorer.routes.js";
import { cacheRouter }        from "./routes/cache.routes.js";
import { activityRouter }     from "./routes/activity.routes.js";
import { runContextMiddleware } from "./middleware/run-context.middleware.js";
import { seedConfiguredSources } from "./services/metadata.service.js";

// Auto-detect the CodeMie proxy URL before any services start.
// This updates process.env.ANTHROPIC_BASE_URL if it was not set or the port is stale.
await detectAndSetProxyUrl(process.env.ANTHROPIC_API_KEY);

const missing = missingConfiguration();
if (missing.length) throw new Error(`Missing required configuration: ${missing.join(", ")}`);
try {
  await initialiseAuditStore();
} catch (err) {
  console.warn("Audit store unavailable (PostgreSQL not reachable) — continuing without audit logging:", err.message);
}
try {
  await seedConfiguredSources();
} catch (err) {
  console.warn("Metadata source seeding failed — continuing:", err.message);
}

const app = express();
const corsOrigin = (origin, callback) => {
  if (!origin || /^http:\/\/localhost(:\d+)?$/.test(origin) || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) {
    callback(null, true);
  } else {
    callback(new Error(`CORS: origin not allowed: ${origin}`));
  }
};
app.use(cors({ origin: corsOrigin }));
app.use(express.json({ limit: "1mb" }));
app.use(runContextMiddleware);
app.get("/health", (_req, res) => res.json({ status: "ok" }));

// Diagnostic endpoint — shows which proxy URL and API key the server is using.
app.get("/api/config-check", (_req, res) => {
  const token = config.anthropicAuthToken;
  const key   = config.anthropicApiKey;
  const mask  = (v) => v ? `${v.slice(0, 8)}...` : "(not set)";
  res.json({
    ANTHROPIC_BASE_URL:   process.env.ANTHROPIC_BASE_URL || "(not set)",
    ANTHROPIC_AUTH_TOKEN: mask(token),
    ANTHROPIC_API_KEY:    mask(key),
    ANTHROPIC_MODEL:      config.anthropicModel,
    auth_method:          token ? "Bearer (authToken)" : key ? "x-api-key (apiKey)" : "none",
  });
});
app.use("/api", chatRouter);
app.use("/api/metadata",   metadataRouter);
app.use("/api/templates", sqlTemplateRouter);
app.use("/api/github",      githubRouter);
app.use("/api/dashboard",       dashboardRouter);
app.use("/api/execution",       executionRouter);
app.use("/api/skills",          skillRouter);
app.use("/api/conversations",   conversationRouter);
app.use("/api/pg-explorer",     pgExplorerRouter);
app.use("/api/cache",           cacheRouter);
app.use("/api/activity",        activityRouter);

app.use((_req, res) => {
  res.status(404).json({ error: "Not found." });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: error?.message || "The request could not be completed." });
});

app.listen(config.port, () => {
  const key = config.anthropicApiKey || "(not set)";
  const maskedKey = key.length > 8 ? `${key.slice(0, 8)}...` : key;
  console.log(`Backend listening on http://localhost:${config.port}`);
  console.log(`  ANTHROPIC_BASE_URL : ${process.env.ANTHROPIC_BASE_URL || "(not set)"}`);
  console.log(`  ANTHROPIC_API_KEY  : ${maskedKey}`);
  console.log(`  ANTHROPIC_MODEL    : ${config.anthropicModel}`);
  console.log(`  Config check       : http://localhost:${config.port}/api/config-check`);
});
