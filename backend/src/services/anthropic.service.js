import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config/env.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery } from "./mssql.service.js";
import { getSystemPrompt } from "./prompt.service.js";

const client = new Anthropic({
  apiKey: config.anthropicApiKey,
  ...(config.anthropicBaseUrl && { baseURL: config.anthropicBaseUrl }),
});
const MAX_TOOL_ROUNDS = 8;

const tools = [
  {
    name: "run_snowflake_query",
    description: `Execute one read-only SQL statement against the Snowflake data warehouse (database: ${config.snowflake.database}, schema: ${config.snowflake.schema}). Use this tool for tables in ANALYTICS_DB. Results are limited to 200 rows.`,
    input_schema: {
      type: "object",
      properties: { sql: { type: "string", description: "One read-only Snowflake SQL statement." } },
      required: ["sql"],
      additionalProperties: false,
    },
  },
  {
    name: "run_sql_server_query",
    description: `Execute one read-only SQL statement against the SQL Server database (server: ${config.mssql.host}, database: ${config.mssql.database}, schema: ${config.mssql.schema}). Use this tool for tables in the insurance-db. Results are limited to 200 rows.`,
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

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await client.messages.create({
      model: config.anthropicModel,
      max_tokens: 1800,
      system,
      messages,
      tools,
    });

    const toolUses = response.content.filter((block) => block.type === "tool_use");
    if (!toolUses.length) {
      const answer = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n\n");
      return { answer: answer || "Claude returned no displayable text.", toolCalls };
    }

    messages.push({ role: "assistant", content: response.content });
    const results = [];
    for (const toolUse of toolUses) {
      let result;
      if (toolUse.name === "run_snowflake_query") {
        result = await snowflakeQuery(toolUse.input.sql);
      } else if (toolUse.name === "run_sql_server_query") {
        result = await mssqlQuery(toolUse.input.sql);
      } else {
        result = { ok: false, error: `Unsupported tool: ${toolUse.name}` };
      }
      toolCalls.push({ name: toolUse.name, input: toolUse.input, result });
      results.push({
        type: "tool_result",
        tool_use_id: toolUse.id,
        content: JSON.stringify(result),
        is_error: !result.ok,
      });
    }
    messages.push({ role: "user", content: results });
  }
  return { answer: "The request exceeded the maximum permitted number of database queries.", toolCalls };
}
