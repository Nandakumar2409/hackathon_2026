/**
 * SQL Cache Service — main orchestrator for the SQL Template Repository.
 *
 * Processing order (mandatory per spec):
 *  1. Resolve target table via Metadata Repository
 *  2. Identify standardised Validation Type
 *  3. Search SQL Template Repository
 *  4. Reuse existing parameterized template  (Rule 1/2)
 *  5. Convert dialect from existing template  (Rule 3)
 *  6. Store newly generated template
 *  7. Execute SQL
 */

import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config/env.js";
import { resolveValidationType } from "./validation-type-resolver.service.js";
import { parameterizeSql, isParameterized } from "./sql-parameterizer.service.js";
import { applyReplacements, paramsFromMetadata } from "./parameter-replacement.service.js";
import * as templateRepo from "../repositories/sql-template.repository.js";
import { getTables, getColumnsByTableId } from "../repositories/metadata.repository.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }    from "./mssql.service.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

function dbTypeFromToolName(toolName) {
  if (toolName === "run_snowflake_query") return "snowflake";
  if (toolName === "run_sql_server_query") return "mssql";
  return null;
}

function dbConfigFor(dbType) {
  if (dbType === "snowflake") return { database: config.snowflake.database, schema: config.snowflake.schema };
  if (dbType === "mssql")     return { database: config.mssql.database,     schema: config.mssql.schema     };
  return {};
}

/** Extract bare table name from the FROM clause of a SQL statement. */
function extractTableNameFromSql(sql) {
  const m = sql.match(/\bFROM\s+(?:["'`[\]]?\w+["'`[\]]?\.){0,2}["'`[\]]?(\w+)["'`[\]]?/i);
  return m ? m[1].replace(/["'`[\]]/g, "").toUpperCase() : null;
}

/** Case-insensitive search for a table whose name appears anywhere in the user message. */
async function findTableMentionedInMessage(message) {
  const upper = message.toUpperCase();
  const tables = await getTables({ activeOnly: true });
  const matches = tables.filter((t) => upper.includes(t.table_name.toUpperCase()));
  // Highest-priority match first
  return matches.sort((a, b) => b.priority - a.priority)[0] ?? null;
}

async function fetchColumnsFor(tableRow) {
  if (!tableRow) return [];
  try { return await getColumnsByTableId(tableRow.id); }
  catch (_) { return []; }
}

function executeQuery(sql, dbType) {
  if (dbType === "snowflake") return snowflakeQuery(sql);
  if (dbType === "mssql")     return mssqlQuery(sql);
  return Promise.resolve({ ok: false, error: "Unknown database type" });
}

function formatCachedAnswer(queryResult, validationType, tableName, templateId) {
  const { rows = [], rowsReturned = 0, durationMs = 0 } = queryResult;

  const header = `### ${validationType} — ${tableName}\n\n`;
  const meta   = `*Served from SQL Template Cache (template #${templateId}) — ${rowsReturned} row(s) in ${durationMs} ms.*\n\n`;

  if (!rows.length) return `${header}${meta}No rows returned.`;

  const keys  = Object.keys(rows[0]);
  const sep   = keys.map(() => "---").join(" | ");
  const head  = `| ${keys.join(" | ")} |`;
  const body  = rows.map((r) => `| ${keys.map((k) => r[k] ?? "") .join(" | ")} |`).join("\n");
  return `${header}${meta}${head}\n| ${sep} |\n${body}`;
}

// ── Dialect Conversion (Rule 3) ───────────────────────────────────────────────

async function convertToDialect(sourceTemplate, targetDbType) {
  const client = new Anthropic({
    apiKey: config.anthropicApiKey,
    ...(config.anthropicBaseUrl && { baseURL: config.anthropicBaseUrl }),
  });

  const prompt = [
    `Convert the following parameterized SQL from ${sourceTemplate.database_type} dialect to ${targetDbType} dialect.`,
    "Preserve every {{PLACEHOLDER}} token exactly as written — do not resolve them.",
    "Return ONLY the converted SQL with no explanation or markdown fencing.",
    "",
    `Original SQL (${sourceTemplate.database_type}):`,
    sourceTemplate.parameterized_sql,
  ].join("\n");

  try {
    const response = await client.messages.create({
      model:      config.anthropicModel,
      max_tokens: 800,
      messages:   [{ role: "user", content: prompt }],
    });

    const convertedSql = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim()
      .replace(/^```[a-z]*\n?/i, "")
      .replace(/```$/, "")
      .trim();

    if (!convertedSql) return null;

    // Store the new dialect variant
    const id = await templateRepo.upsertTemplate({
      validationType:      sourceTemplate.validation_type,
      databaseType:        targetDbType,
      transformationLogic: sourceTemplate.transformation_logic,
      sqlTemplate:         convertedSql.replace(/\{\{[\w_]+\}\}/g, "?"),
      parameterizedSql:    convertedSql,
    });

    if (id) {
      console.log(
        `SQL dialect converted: ${sourceTemplate.database_type} → ${targetDbType}`,
        `validation_type="${sourceTemplate.validation_type}" id=${id}`
      );
      return templateRepo.getTemplateById(id);
    }
    return null;
  } catch (err) {
    console.warn(`Dialect conversion failed: ${err.message}`);
    return null;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Attempt to serve a validation request entirely from the template cache.
 *
 * Returns { answer, toolCalls, fromCache: true } if successful,
 * or null if the request must go to the LLM.
 */
export async function tryServeFromCache(message, dbType) {
  // Step 1 — identify canonical validation type
  const validationType = resolveValidationType(message);
  if (!validationType) return null;

  // Step 2 — find the target table in the message
  const tableRow = await findTableMentionedInMessage(message);
  if (!tableRow) return null;

  // Step 3 — look up template (Rule 1/2)
  let template = await templateRepo.findTemplate(validationType, dbType);

  // Step 4 — Rule 3: same type, any DB → convert dialect
  if (!template) {
    const anyTemplate = await templateRepo.findTemplateAnyDb(validationType);
    if (anyTemplate && anyTemplate.database_type !== dbType) {
      template = await convertToDialect(anyTemplate, dbType);
    }
  }

  if (!template) return null;

  // Step 5 — resolve runtime parameters from metadata
  const columns = await fetchColumnsFor(tableRow);
  const params  = paramsFromMetadata(tableRow, columns);
  const execSql = applyReplacements(template.parameterized_sql, params);

  // Step 6 — execute
  const result = await executeQuery(execSql, dbType);
  if (!result.ok) return null;  // fall back to LLM on execution failure

  // Step 7 — update usage statistics
  await templateRepo.incrementUsage(template.id);

  const answer = formatCachedAnswer(result, validationType, tableRow.table_name, template.id);

  return {
    answer,
    toolCalls: [
      {
        name:   dbType === "snowflake" ? "run_snowflake_query" : "run_sql_server_query",
        input:  { sql: execSql },
        result,
        fromCache: true,
        templateId: template.id,
      },
    ],
    fromCache: true,
  };
}

/**
 * Called after the LLM runs.
 * Extracts any SQL from tool calls, parameterizes it, and stores new templates.
 *
 * This is fire-and-forget — callers should .catch() any errors.
 */
export async function extractAndStoreTemplates(message, toolCalls) {
  const validationType = resolveValidationType(message);
  if (!validationType || !toolCalls?.length) return;

  for (const call of toolCalls) {
    const sql = call.input?.sql;
    if (!sql || !call.result?.ok) continue;

    const dbType = dbTypeFromToolName(call.name);
    if (!dbType) continue;

    const tableName = extractTableNameFromSql(sql);
    if (!tableName) continue;

    const { database, schema } = dbConfigFor(dbType);

    // Fetch column metadata for better parameterization
    let columns = [];
    try {
      const tables = await getTables({ search: tableName, activeOnly: true });
      if (tables.length) columns = await fetchColumnsFor(tables[0]);
    } catch (_) {}

    const paramSql = parameterizeSql(sql, {
      databaseName:  database,
      schemaName:    schema,
      tableName,
      columns,
      validationType,
    });

    if (!isParameterized(paramSql)) continue;   // nothing was replaced — skip

    const id = await templateRepo.upsertTemplate({
      validationType,
      databaseType:      dbType,
      transformationLogic: null,
      sqlTemplate:       sql,
      parameterizedSql:  paramSql,
    });

    if (id) {
      console.log(
        `SQL template stored: validation_type="${validationType}"`,
        `db="${dbType}" table="${tableName}" id=${id}`
      );
    }
  }
}

/**
 * Determine which database type is the primary target for a given message.
 * Falls back to 'snowflake' when the message doesn't clearly reference one.
 */
export function detectDbType(message) {
  const upper = message.toUpperCase();
  if (/SQL\s*SERVER|MSSQL|INSURANCE|T-SQL/i.test(upper)) return "mssql";
  return "snowflake";
}
