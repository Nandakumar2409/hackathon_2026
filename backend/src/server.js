import express from "express";
import cors from "cors";
import { config, missingConfiguration } from "./config/env.js";
import { initialiseAuditStore } from "./repositories/audit.repository.js";
import { chatRouter } from "./routes/chat.routes.js";
import { metadataRouter } from "./routes/metadata.routes.js";
import { sqlTemplateRouter } from "./routes/sql-template.routes.js";
import { githubRouter }      from "./routes/github.routes.js";
import { seedConfiguredSources } from "./services/metadata.service.js";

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
app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.use("/api", chatRouter);
app.use("/api/metadata",   metadataRouter);
app.use("/api/templates", sqlTemplateRouter);
app.use("/api/github",   githubRouter);
app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: error?.message || "The request could not be completed." });
});

app.listen(config.port, () => console.log(`Backend listening on http://localhost:${config.port}`));
