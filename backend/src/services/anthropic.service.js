import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config/env.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery } from "./mssql.service.js";
import { getSystemPrompt } from "./prompt.service.js";
import * as activityLog from "./activity-log.service.js";

const MAX_TOOL_ROUNDS = 8;

// Lazily create the Anthropic client so it always picks up the live proxy URL.
// detect-proxy.js runs at server startup and may update process.env.ANTHROPIC_BASE_URL
// after this module is first imported, so we must NOT snapshot the URL at import time.
let _cachedClient = null;
let _cachedBaseUrl = undefined;

function getClient() {
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  if (_cachedClient && _cachedBaseUrl === baseUrl) return _cachedClient;
  _cachedBaseUrl = baseUrl;
  // Prefer authToken (Bearer header) when set — used by the CodeMie session proxy.
  // Fall back to apiKey (x-api-key header) for direct Anthropic API access.
  _cachedClient = new Anthropic({
    ...(config.anthropicAuthToken
      ? { authToken: config.anthropicAuthToken }
      : { apiKey: config.anthropicApiKey ?? "" }),
    ...(baseUrl && { baseURL: baseUrl }),
    timeout: 60_000,
  });
  return _cachedClient;
}

const tools = [
  {
    name: "run_snowflake_query",
    description: `Execute one read-only SQL statement against the Snowflake data warehouse (database: ${config.snowflake.database || "SNOWFLAKE_DB"}, schema: ${config.snowflake.schema || "PUBLIC"}). Use for Snowflake tables. Results are limited to 200 rows.`,
    input_schema: {
      type: "object",
      properties: { sql: { type: "string", description: "One read-only Snowflake SQL statement." } },
      required: ["sql"],
      additionalProperties: false,
    },
  },
  {
    name: "run_sql_server_query",
    description: `Execute one read-only SQL statement against the SQL Server database (server: ${config.mssql.host || "SQL_SERVER_HOST"}, database: ${config.mssql.database || "SQL_SERVER_DB"}, default schema: ${config.mssql.schema || "dbo"}). Use for SQL Server tables. Results are limited to 200 rows.`,
    input_schema: {
      type: "object",
      properties: { sql: { type: "string", description: "One read-only T-SQL SELECT statement." } },
      required: ["sql"],
      additionalProperties: false,
    },
  },
];

export async function answerQuestion(history) {
  const messages = history.map(({ role, content }) => ({ role, content }));
  const toolCalls = [];
  const system = await getSystemPrompt();
  let inputTokens = 0;
  let outputTokens = 0;

  activityLog.log("ai", "Sending question to Claude AI", null, 10);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await getClient().messages.create({
      model: config.anthropicModel,
      max_tokens: 1800,
      system,
      messages,
      tools,
    });

    inputTokens  += response.usage?.input_tokens  ?? 0;
    outputTokens += response.usage?.output_tokens ?? 0;

    const toolUses = response.content.filter((block) => block.type === "tool_use");
    if (!toolUses.length) {
      const answer = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n\n");
      activityLog.log("success", "AI response received", { inputTokens, outputTokens, toolRounds: round }, 100);
      activityLog.completeRun({ inputTokens, outputTokens, toolRounds: round });
      return {
        answer: answer || "Claude returned no displayable text.",
        toolCalls,
        usage: { inputTokens, outputTokens },
      };
    }

    messages.push({ role: "assistant", content: response.content });
    const results = [];
    for (const toolUse of toolUses) {
      const dbLabel = toolUse.name === "run_snowflake_query" ? "Snowflake" : "SQL Server";
      activityLog.log("db", `Executing ${dbLabel} query`, { sql: toolUse.input.sql?.slice(0, 200) });
      let result;
      try {
        if (toolUse.name === "run_snowflake_query") {
          result = await snowflakeQuery(toolUse.input.sql);
        } else if (toolUse.name === "run_sql_server_query") {
          result = await mssqlQuery(toolUse.input.sql);
        } else {
          result = { ok: false, error: `Unsupported tool: ${toolUse.name}` };
        }
        const rowCount = Array.isArray(result.rows) ? result.rows.length : "n/a";
        activityLog.log("success", `${dbLabel} returned ${rowCount} row(s)`, { rows: rowCount });
      } catch (err) {
        result = { ok: false, error: `Tool execution failed: ${err.message}` };
        activityLog.log("error", `${dbLabel} query failed: ${err.message}`);
      }
      toolCalls.push({ name: toolUse.name, input: toolUse.input, result });
      results.push({
        type: "tool_result",
        tool_use_id: toolUse.id,
        content: JSON.stringify(result),
        is_error: !result.ok,
      });
    }
    activityLog.log("ai", `Sending ${results.length} query result(s) back to Claude for analysis`);
    messages.push({ role: "user", content: results });
  }
  activityLog.log("warning", "Maximum AI rounds reached without a final answer");
  activityLog.failRun(new Error("Max tool rounds exceeded"), "The question required too many database queries. Try a more specific question.");
  return {
    answer: "The request exceeded the maximum permitted number of database queries.",
    toolCalls,
    usage: { inputTokens, outputTokens },
  };
}
