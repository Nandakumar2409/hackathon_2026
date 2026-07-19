import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config/env.js";

// import.meta.dirname requires Node ≥20.11 — use fileURLToPath for Node 18 compat
const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

export async function getSystemPrompt() {
  const [workflow, discovery] = await Promise.all([
    readFile(resolve(root, "skill.md"), "utf8"),
    readFile(resolve(root, "schema_discovery_skill.md"), "utf8")
  ]);

  // Build the database connection section from live config so the AI always
  // references the actual server and database names, not hardcoded placeholders.
  const sf  = config.snowflake;
  const ms  = config.mssql;
  const dbSection = [
    "## Available databases and tools",
    "",
    "| Database | Type | Default schema | Tool |",
    "|---|---|---|---|",
    `| \`${ms.database}\` | SQL Server (${ms.host}:${ms.port}) | \`${ms.schema}\` | \`run_sql_server_query\` |`,
    `| \`${sf.database}\` | Snowflake (${sf.account}) | \`${sf.schema}\` | \`run_snowflake_query\` |`,
    "",
    "**Tool selection rules:**",
    `- Questions about \`${ms.database}\` or tables found on SQL Server → use \`run_sql_server_query\``,
    `- Questions about \`${sf.database}\` or tables found on Snowflake → use \`run_snowflake_query\``,
    "- If uncertain which database contains the requested table, refer to the **Available Tables** list injected in the user message — the application has pre-loaded it from the PostgreSQL Metadata Repository. Do NOT run INFORMATION_SCHEMA queries.",
  ].join("\n");

  return `${workflow}\n\n${dbSection}\n\n---\n\n${discovery}`;
}
