/**
 * SQL Cache Service — orchestrates the SQL Template Repository.
 *
 * Processing order for cache lookup:
 *  1. Resolve canonical Validation Type from user message (regex)
 *  2. Semantic similarity fallback when regex finds no type
 *  3a. Template lookup by (type + db) — BEFORE table lookup
 *  3b. Dialect conversion fallback (type, any db → convert → store)
 *  4a. Table lookup in PostgreSQL metadata_tables
 *  4b. Warehouse information schema discovery when 4a misses (targeted search)
 *  5. Execute SQL using resolved params
 *
 * Template storage after LLM run:
 *  1. Extract qualifiers (db/schema/table) from the generated SQL itself
 *  2. Parameterize using those actual qualifiers (not config defaults)
 *  3. Upsert into validation_sql_templates
 */

import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config/env.js";
import { resolveValidationType } from "./validation-type-resolver.service.js";
import { parameterizeSql, isParameterized } from "./sql-parameterizer.service.js";
import { applyReplacements, buildReplacementParams, paramsFromMetadata } from "./parameter-replacement.service.js";
import { embed } from "./embedding.service.js";
import * as templateRepo from "../repositories/sql-template.repository.js";
import { findSimilarPrompt, findSimilarPromptWithSql } from "../repositories/prompt.repository.js";
import { getTables, getColumnsByTableId } from "../repositories/metadata.repository.js";
import { executeReadOnlyQuery as snowflakeQuery } from "./snowflake.service.js";
import { executeReadOnlyQuery as mssqlQuery }    from "./mssql.service.js";
import { discoverTable } from "./schema-discovery.service.js";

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

function extractSqlQualifiers(sql) {
  let m = sql.match(
    /\bFROM\s+["'`\[]?(\w+)["'`\]]?\s*\.\s*["'`\[]?(\w+)["'`\]]?\s*\.\s*["'`\[]?(\w+)["'`\]]?/i
  );
  if (m) return { database: m[1], schema: m[2], table: m[3].toUpperCase() };

  m = sql.match(/\bFROM\s+["'`\[]?(\w+)["'`\]]?\s*\.\s*["'`\[]?(\w+)["'`\]]?(?!\s*\.)/i);
  if (m) return { database: null, schema: m[1], table: m[2].toUpperCase() };

  m = sql.match(/\bFROM\s+["'`\[]?(\w+)["'`\]]?/i);
  if (m) return { database: null, schema: null, table: m[1].toUpperCase() };

  return null;
}

// ── Warehouse naming convention helpers ──────────────────────────────────────

// Maps common warehouse prefix abbreviations → their natural-language expansions.
const WAREHOUSE_PREFIX_MAP = {
  DIM:  ["dimension", "dimensions"],
  FACT: ["fact", "facts"],
  FCT:  ["fact", "facts"],
  STG:  ["staging", "stage", "staged"],
  SRC:  ["source"],
  RAW:  ["raw"],
  RPT:  ["report", "reports", "reporting"],
  ODS:  ["operational"],
  TMP:  ["temp", "temporary"],
  TEMP: ["temp", "temporary"],
  LKP:  ["lookup"],
  REF:  ["reference"],
  AGG:  ["aggregate", "aggregated", "aggregation"],
  SUM:  ["summary"],
  MART: ["mart"],
  WRK:  ["work", "working"],
  INT:  ["intermediate"],
  BASE: ["base"],
  HIST: ["history", "historical"],
  CURR: ["current"],
  SNAP: ["snapshot"],
};

// Maps common component abbreviations → their natural-language expansions.
const COMPONENT_ABBREV_MAP = {
  CUST:  ["customer", "customers"],
  ADDR:  ["address", "addresses"],
  DEPT:  ["department", "departments"],
  PROD:  ["product", "products"],
  ORD:   ["order", "orders"],
  INV:   ["invoice", "invoices"],
  ACCT:  ["account", "accounts"],
  TXN:   ["transaction", "transactions"],
  TRANS: ["transaction", "transactions"],
  EMP:   ["employee", "employees"],
  LOC:   ["location", "locations"],
  CAT:   ["category", "categories"],
  GEO:   ["geography", "geographic", "region"],
  ORG:   ["organization", "organisations"],
  PROD:  ["product", "products"],
};

function prefixMatchesMessage(prefix, msgWordsSet) {
  // Direct abbreviation in message ("dim customer" → "DIM" matches)
  if (msgWordsSet.has(prefix)) return true;
  const expansions = WAREHOUSE_PREFIX_MAP[prefix];
  if (!expansions) return false;
  return expansions.some((exp) => msgWordsSet.has(exp.toUpperCase()));
}

function componentMatches(part, msgWordsSet) {
  // Exact
  if (msgWordsSet.has(part)) return true;
  // Plural/singular: ORDERS↔ORDER, CUSTOMERS↔CUSTOMER
  if (msgWordsSet.has(part + "S")) return true;
  if (part.endsWith("S") && msgWordsSet.has(part.slice(0, -1))) return true;
  if (part.endsWith("IES") && msgWordsSet.has(part.slice(0, -3) + "Y")) return true;
  // Abbreviation expansion: CUST → customer
  const expansions = COMPONENT_ABBREV_MAP[part];
  if (expansions) return expansions.some((exp) => msgWordsSet.has(exp.toUpperCase()));
  return false;
}

/**
 * Score a table name against the message words using warehouse naming conventions.
 * Returns 0 if no meaningful match found.
 *
 * Scoring: each matching component = +20, matching prefix expansion = +20.
 * A non-prefix (core entity) component must match for any score to count.
 */
function scoreByComponents(tableName, msgWordsSet) {
  const parts = tableName.split("_").filter(Boolean);
  if (parts.length < 2) return 0; // single-word tables already covered by prefix-forward tier

  const firstIsPurePrefix = WAREHOUSE_PREFIX_MAP[parts[0]] !== undefined;
  const nonPrefixParts    = firstIsPurePrefix ? parts.slice(1) : parts;

  // At least one core (non-prefix) component must appear in the message
  const nonPrefixMatches = nonPrefixParts.filter((p) => componentMatches(p, msgWordsSet)).length;
  if (nonPrefixMatches === 0) return 0;

  let score = nonPrefixMatches * 20;

  // Bonus if the prefix itself is hinted in the message
  if (firstIsPurePrefix && prefixMatchesMessage(parts[0], msgWordsSet)) {
    score += 20;
  }

  return score;
}

/**
 * Find the best matching metadata table row for a user message.
 *
 * Score tiers (higher always beats lower; priority breaks ties within a tier):
 *   300 — exact literal match          ("DIM_CUSTOMER" appears verbatim in message)
 *   200 — near-exact (strip last char) ("DIM_CUSTOME" in message — handles some plurals)
 *   100 — prefix-forward               (a message word is a prefix of the table name)
 *   1–99 — component matching          (warehouse naming conventions: DIM_, FACT_, etc.)
 */
export async function findTableMentionedInMessage(message) {
  const upper    = message.toUpperCase();
  const msgWords = new Set(upper.split(/\s+/).filter((w) => w.length > 2));

  let tables = [];
  try {
    tables = await getTables({ activeOnly: true });
  } catch (_) { return null; }

  const scored = tables.flatMap((t) => {
    const name = t.table_name.toUpperCase();

    if (upper.includes(name))                                  return [{ table: t, score: 300 }];
    if (name.length > 3 && upper.includes(name.slice(0, -1))) return [{ table: t, score: 200 }];

    const fwdWord = upper.split(/\s+/).find((w) => w.length > 3 && name.startsWith(w));
    if (fwdWord) {
      // If the message hints a DW prefix (e.g. "DIM") but this table has no such
      // prefix, the forward match is misleading — "CUSTOMER" in the message should
      // not rank CUSTOMER_MASTER (score 100) above DIM_CUSTOMERS (score 40).
      // Degrade to 5 so any DW-prefixed component match beats it.
      const tParts   = name.split("_");
      const tPrefix  = WAREHOUSE_PREFIX_MAP[tParts[0]] ? tParts[0] : null;
      const degraded = Object.keys(WAREHOUSE_PREFIX_MAP).some(
        (p) => prefixMatchesMessage(p, msgWords) && p !== tPrefix
      );
      return [{ table: t, score: degraded ? 5 : 100 }];
    }

    const compScore = scoreByComponents(name, msgWords);
    if (compScore > 0) return [{ table: t, score: compScore }];

    return [];
  });

  if (!scored.length) return null;
  const maxScore = Math.max(...scored.map((s) => s.score));
  const best = scored
    .filter((s) => s.score === maxScore)
    .sort((a, b) => b.table.priority - a.table.priority)[0];

  // If the best match is still a weak (score < 100) or degraded match, and the
  // message hints a DW prefix the table doesn't carry → defer to discovery.
  if (maxScore < 100) {
    const tableParts  = best.table.table_name.toUpperCase().split("_");
    const tablePrefix = WAREHOUSE_PREFIX_MAP[tableParts[0]] ? tableParts[0] : null;
    const prefixHinted = Object.keys(WAREHOUSE_PREFIX_MAP).some(
      (p) => prefixMatchesMessage(p, msgWords) && p !== tablePrefix
    );
    if (prefixHinted) return null;
  }

  return best.table;
}

/**
 * Fallback: extract a likely table name from message text when metadata tables
 * don't contain a match.
 *
 * Iterates over words by index so that adjacent keywords like "CHECK FROM DIM"
 * are handled correctly: CHECK skips "FROM" (SKIP), then FROM picks up "DIM"
 * and combines it with the next word → "DIM_CUSTOMER".  A regex matchAll
 * approach fails here because the leading space consumed by one keyword match
 * prevents the immediately following keyword from matching.
 */
export function extractTableFromMessageText(message) {
  const upper = message.toUpperCase();

  // Words that are never actual table names
  const SKIP = new Set([
    // generic structural nouns
    "TABLES", "DATABASE", "DATABASES", "SCHEMA", "SCHEMAS",
    "RECORDS", "FIELDS", "COLUMNS", "QUERY", "QUERIES", "THE",
    // DQ-specific terms
    "NULLS", "NULL", "DUPLICATES", "DUPLICATE", "BLANKS", "BLANK",
    "MISSING", "INVALID", "VALID", "VALUES", "ROWS", "DATA",
    "ERRORS", "ISSUES", "CHECKS", "RESULTS",
    // SQL keywords / prepositions
    "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER",
    "CROSS", "GROUP", "ORDER", "HAVING", "LIMIT", "WITH", "INTO",
    "PRIMARY", "FOREIGN", "KEY", "KEYS", "INDEX", "INDICES", "INDEXES",
    "CONSTRAINT", "CONSTRAINTS", "REFERENCES", "UNIQUE", "DEFAULT",
    "AND", "NOT", "ALL", "ANY", "SOME", "BETWEEN", "LIKE",
  ]);

  const KEYWORDS = new Set(["IN", "ON", "FOR", "OF", "FROM", "TABLE", "CHECK", "VALIDATE", "THE"]);
  const WORD_RE  = /^[A-Z][A-Z0-9_]{2,}$/;

  const words = upper.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    if (!KEYWORDS.has(words[i])) continue;
    const candidate = words[i + 1];
    if (!candidate || !WORD_RE.test(candidate) || SKIP.has(candidate)) continue;

    if (WAREHOUSE_PREFIX_MAP[candidate]) {
      // Known prefix — combine with the immediately following word (e.g. DIM + CUSTOMER → DIM_CUSTOMER)
      const next2 = words[i + 2];
      if (next2 && WORD_RE.test(next2) && !SKIP.has(next2)) return `${candidate}_${next2}`;
      // bare prefix with no useful following word — keep scanning
      continue;
    }

    return candidate;
  }

  // Word-scan fallback: return first non-stop long word
  const STOP = new Set([
    "CHECK", "FIND", "SHOW", "LIST", "VALIDATE", "DUPLICATE", "NULL", "DATA",
    "RECORD", "COLUMN", "TABLE", "FROM", "WHERE", "SELECT", "COUNT", "ROWS",
    "WITH", "HAVE", "THAT", "THIS", "WHICH", "WHAT", "WHEN", "DOES", "MISSING",
    "EMPTY", "BLANK", "USING", "LIKE", "INTO", "ONLY", "EACH", "BETWEEN",
    "SHOULD", "MUST", "NEED", "WANT", "WILL", "WOULD", "COULD", "THAN",
    "THESE", "THOSE", "THEIR", "SOME", "MANY", "MORE", "MOST", "LESS",
    "RETRIEVE", "VERIFY", "FETCH", "RETURN", "DISPLAY", "DESCRIBE", "REPORT",
    "ANALYZE", "ANALYSE", "SUMMARIZE", "EXPLAIN", "COMPARE", "IDENTIFY", "SEARCH",
    ...SKIP,
  ]);
  const fallbackWords = upper.match(/\b[A-Z][A-Z0-9_]{3,}\b/g) || [];
  const candidates    = fallbackWords.filter((w) => !STOP.has(w));
  return candidates[0] || null;
}

async function fetchColumnsFor(tableRow) {
  if (!tableRow || !tableRow.id) return [];   // id is null for transient (unpersisted) rows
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
  const keys = Object.keys(rows[0]);
  const sep  = keys.map(() => "---").join(" | ");
  const head = `| ${keys.join(" | ")} |`;
  const body = rows.map((r) => `| ${keys.map((k) => r[k] ?? "").join(" | ")} |`).join("\n");
  return `${header}${meta}${head}\n| ${sep} |\n${body}`;
}

/**
 * Replace every word-boundary occurrence of oldTable with newTable in SQL.
 * Only substitutes when both names are present and differ.
 */
function substituteTableInSql(sql, oldTable, newTable) {
  if (!oldTable || !newTable) return sql;
  if (oldTable.toUpperCase() === newTable.toUpperCase()) return sql;
  const escaped = oldTable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return sql.replace(new RegExp(`\\b${escaped}\\b`, "gi"), newTable);
}

function formatPromptCachedAnswer(queryResult, tableName, sqlMatch) {
  const { rows = [], rowsReturned = 0, durationMs = 0 } = queryResult;
  const pct    = (sqlMatch.similarity * 100).toFixed(0);
  const header = `### Query results — ${tableName}\n\n`;
  const meta   = `*Served from Prompt SQL Cache (${pct}% match to prior query) — ${rowsReturned} row(s) in ${durationMs} ms.*\n\n`;
  if (!rows.length) return `${header}${meta}No rows returned.`;
  const keys = Object.keys(rows[0]);
  const sep  = keys.map(() => "---").join(" | ");
  const head = `| ${keys.join(" | ")} |`;
  const body = rows.map((r) => `| ${keys.map((k) => r[k] ?? "").join(" | ")} |`).join("\n");
  return `${header}${meta}${head}\n| ${sep} |\n${body}`;
}

// ── Dialect Conversion ────────────────────────────────────────────────────────

async function convertToDialect(sourceTemplate, targetDbType) {
  const client = new Anthropic({
    ...(config.anthropicAuthToken
      ? { authToken: config.anthropicAuthToken }
      : { apiKey: config.anthropicApiKey ?? "" }),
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
      model: config.anthropicModel,
      max_tokens: 800,
      messages: [{ role: "user", content: prompt }],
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

    const id = await templateRepo.upsertTemplate({
      validationType:      sourceTemplate.validation_type,
      databaseType:        targetDbType,
      transformationLogic: sourceTemplate.transformation_logic,
      sqlTemplate:         convertedSql.replace(/\{\{[\w_]+\}\}/g, "?"),
      parameterizedSql:    convertedSql,
    });

    if (id) {
      console.log(`[sql-cache] Dialect converted ${sourceTemplate.database_type}→${targetDbType}`,
        `type="${sourceTemplate.validation_type}" id=${id}`);
      return templateRepo.getTemplateById(id);
    }
    return null;
  } catch (err) {
    console.warn(`[sql-cache] Dialect conversion failed: ${err.message}`);
    return null;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Attempt to serve a validation request entirely from the template cache.
 *
 * Always returns { result, processingSteps } so callers can show the trace.
 *  - result = null  → cache miss, must go to LLM
 *  - result = {...} → cache hit, use result directly
 *
 * @param {string}        message             - original user message
 * @param {string}        dbType              - "snowflake" | "mssql"
 * @param {number[]|null} precomputedEmbedding
 */
export async function tryServeFromCache(message, dbType, precomputedEmbedding = null) {
  const steps = [];
  const t0 = Date.now();
  let n = 0;

  function push(label, detail, source, status, start, extra = {}) {
    steps.push({ step: ++n, label, detail, source, status, durationMs: Date.now() - start, ...extra });
  }

  // Compute (or reuse) embedding once — shared across Lookup 1 semantic step and Lookup 2
  let embVec = precomputedEmbedding;
  if (!embVec) {
    try { embVec = await embed(message); } catch (_) {}
  }

  // ════════════════════════════════════════════════════════════════════════════
  // LOOKUP 1 — Validation Type → SQL Template
  // ════════════════════════════════════════════════════════════════════════════

  // ── Step 1: Validation type (regex) ────────────────────────────────────────
  let s = Date.now();
  const validationType = resolveValidationType(message);
  push(
    "Validation type resolution",
    validationType || "No match — checking semantic similarity",
    "regex",
    validationType ? "hit" : "miss",
    s
  );

  // ── Step 2: Semantic similarity for type (only when regex missed) ──────────
  let finalType     = validationType;
  let semanticMatch = false;

  if (!finalType && embVec) {
    s = Date.now();
    try {
      const similar = await findSimilarPrompt(embVec, 0.82);
      if (similar) {
        finalType     = similar.validation_type;
        semanticMatch = true;
      }
      push(
        "Semantic similarity lookup (type)",
        similar
          ? `${(similar.similarity * 100).toFixed(0)}% match → "${similar.original_prompt.slice(0, 50)}…" → type="${finalType}"`
          : "No match above 82% threshold",
        "prompt_repository",
        similar ? "hit" : "miss",
        s
      );
    } catch (embErr) {
      push("Semantic similarity lookup (type)", embErr.message, "prompt_repository", "error", s);
    }
  }

  // ── Step 3a: Template lookup (exact: type + db) ────────────────────────────
  let template = null;
  if (finalType) {
    s = Date.now();
    template = await templateRepo.findTemplate(finalType, dbType);
    push(
      `SQL template lookup (${finalType} / ${dbType})`,
      template ? `Template #${template.id} — ${template.usage_count ?? 0} cache hits` : "No exact match",
      "validation_sql_templates",
      template ? "hit" : "miss",
      s
    );

    // ── Step 3b: Dialect conversion (type, any DB) ───────────────────────────
    if (!template) {
      s = Date.now();
      const anyTemplate = await templateRepo.findTemplateAnyDb(finalType);
      if (anyTemplate && anyTemplate.database_type !== dbType) {
        template = await convertToDialect(anyTemplate, dbType);
        push(
          "Dialect conversion fallback",
          template
            ? `Converted ${anyTemplate.database_type}→${dbType} → stored as Template #${template.id}`
            : `Conversion failed from ${anyTemplate.database_type}`,
          "validation_sql_templates",
          template ? "hit" : "miss",
          s
        );
      } else {
        push(
          "Dialect conversion fallback",
          anyTemplate ? "Source template same dialect — no conversion needed"
                      : `No template found for type "${finalType}" in any dialect`,
          "validation_sql_templates",
          "miss",
          s
        );
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // LOOKUP 2 — Prompt SQL Cache (when Lookup 1 has no template)
  // Finds semantically similar past prompts that have stored SQL,
  // filtered by db_type to ensure dialect compatibility.
  // ════════════════════════════════════════════════════════════════════════════
  if (!template && embVec) {
    s = Date.now();
    try {
      const sqlMatch = await findSimilarPromptWithSql(embVec, dbType, 0.82);
      if (sqlMatch) {
        push(
          "Prompt SQL cache lookup",
          `${(sqlMatch.similarity * 100).toFixed(0)}% match → reusing stored SQL from "${sqlMatch.original_prompt.slice(0, 50)}…"`,
          "prompt_repository",
          "hit",
          s
        );

        // Substitute the table name from the current message into the stored SQL
        const storedQualifiers = extractSqlQualifiers(sqlMatch.generated_sql);
        const newTable         = extractTableFromMessageText(message);
        const execSql          = (storedQualifiers?.table && newTable)
          ? substituteTableInSql(sqlMatch.generated_sql, storedQualifiers.table, newTable)
          : sqlMatch.generated_sql;

        s = Date.now();
        const queryResult = await executeQuery(execSql, dbType);
        push(
          `SQL execution (${dbType})`,
          queryResult.ok
            ? `${queryResult.rowsReturned ?? 0} row(s) returned in ${queryResult.durationMs ?? 0}ms`
            : `Execution failed: ${queryResult.error}`,
          dbType,
          queryResult.ok ? "hit" : "error",
          s
        );

        if (!queryResult.ok) return { result: null, processingSteps: steps };

        const displayTable = newTable ?? storedQualifiers?.table ?? "unknown";
        const answer       = formatPromptCachedAnswer(queryResult, displayTable, sqlMatch);

        return {
          result: {
            answer,
            toolCalls: [
              {
                name:          dbType === "snowflake" ? "run_snowflake_query" : "run_sql_server_query",
                input:         { sql: execSql },
                result:        queryResult,
                fromCache:     true,
                fromPromptCache: true,
              },
            ],
            fromCache: true,
            executionDetails: {
              cacheHit:                true,
              fromPromptCache:         true,
              validationType:          null,
              sqlUsed:                 execSql,
              templateId:              null,
              executionTimeMs:         Date.now() - t0,
              metadataLookupPerformed: false,
              similarPromptFound:      true,
              newTemplateCreated:      false,
              tokenUsage:              null,
            },
          },
          processingSteps: steps,
        };
      } else {
        push(
          "Prompt SQL cache lookup",
          "No match above 82% threshold",
          "prompt_repository",
          "miss",
          s
        );
      }
    } catch (err) {
      push("Prompt SQL cache lookup", err.message, "prompt_repository", "error", s);
    }
  }

  if (!template) return { result: null, processingSteps: steps };

  // ── Step 4a: Table lookup — PostgreSQL metadata_tables ────────────────────
  s = Date.now();
  let tableRow = await findTableMentionedInMessage(message);
  let metadataLookupPerformed = false;
  push(
    "Table lookup — PostgreSQL metadata_tables",
    tableRow
      ? [tableRow.database_name, tableRow.schema_name, tableRow.table_name].filter(Boolean).join(".")
      : "No match in PostgreSQL metadata_tables",
    "metadata_tables",
    tableRow ? "hit" : "miss",
    s
  );

  // ── Step 4b: Warehouse discovery when PostgreSQL missed ───────────────────
  if (!tableRow) {
    const nameFromMsg = extractTableFromMessageText(message);
    if (nameFromMsg) {
      s = Date.now();
      try {
        tableRow = await discoverTable(nameFromMsg, dbType);
        push(
          `Table lookup — ${dbType} information schema`,
          tableRow
            ? `Discovered "${tableRow.table_name}" from ${dbType} — saved to PostgreSQL`
            : `"${nameFromMsg}" not found in ${dbType}`,
          `warehouse:${dbType}`,
          tableRow ? "hit" : "miss",
          s,
          { databases: [dbType] }
        );
      } catch (err) {
        push(
          `Table lookup — ${dbType} information schema`,
          err.message,
          `warehouse:${dbType}`,
          "error",
          s,
          { databases: [dbType] }
        );
      }
    } else {
      push(
        "Table name extraction from message",
        "Could not extract a recognisable table name from message text",
        "regex",
        "miss",
        Date.now()
      );
    }
  }

  let params;
  if (tableRow) {
    const columns = await fetchColumnsFor(tableRow);
    params = paramsFromMetadata(tableRow, columns);
    metadataLookupPerformed = true;
  } else {
    const nameFromMsg = extractTableFromMessageText(message);
    if (!nameFromMsg) return { result: null, processingSteps: steps };
    const { database, schema } = dbConfigFor(dbType);
    params = buildReplacementParams({ database, schema, table: nameFromMsg });
  }

  const execSql = applyReplacements(template.parameterized_sql, params);

  if (/\{\{[A-Z_]+\}\}/.test(execSql)) {
    const remaining = execSql.match(/\{\{[A-Z_]+\}\}/g);
    console.warn(`[sql-cache] Unresolved placeholder(s) ${remaining.join(", ")} — falling back to LLM`);
    push(
      "SQL placeholder resolution",
      `Unresolved: ${remaining.join(", ")} — falling back to LLM`,
      "validation_sql_templates",
      "miss",
      Date.now()
    );
    return { result: null, processingSteps: steps };
  }

  // ── Step 5: Execute ─────────────────────────────────────────────────────────
  s = Date.now();
  const queryResult = await executeQuery(execSql, dbType);
  push(
    `SQL execution (${dbType})`,
    queryResult.ok
      ? `${queryResult.rowsReturned ?? 0} row(s) returned in ${queryResult.durationMs ?? 0}ms`
      : `Execution failed: ${queryResult.error}`,
    dbType,
    queryResult.ok ? "hit" : "error",
    s
  );

  if (!queryResult.ok) return { result: null, processingSteps: steps };

  await templateRepo.incrementUsage(template.id);

  const executionTimeMs  = Date.now() - t0;
  const displayTable     = tableRow?.table_name ?? extractTableFromMessageText(message) ?? "unknown";
  const answer           = formatCachedAnswer(queryResult, finalType, displayTable, template.id);

  return {
    result: {
      answer,
      toolCalls: [
        {
          name:       dbType === "snowflake" ? "run_snowflake_query" : "run_sql_server_query",
          input:      { sql: execSql },
          result:     queryResult,
          fromCache:  true,
          templateId: template.id,
        },
      ],
      fromCache: true,
      executionDetails: {
        cacheHit:                true,
        validationType:          finalType,
        sqlUsed:                 execSql,
        templateId:              template.id,
        executionTimeMs,
        metadataLookupPerformed,
        similarPromptFound:      semanticMatch,
        newTemplateCreated:      false,
        tokenUsage:              null,
      },
    },
    processingSteps: steps,
  };
}

/**
 * Called after the LLM runs.
 * Extracts SQL qualifiers from the generated SQL itself, parameterizes,
 * and upserts into validation_sql_templates.
 * Returns the number of new templates stored.
 */
export async function extractAndStoreTemplates(message, toolCalls) {
  const validationType = resolveValidationType(message);
  if (!validationType || !toolCalls?.length) return 0;

  let stored = 0;
  for (const call of toolCalls) {
    const sql = call.input?.sql;
    if (!sql || !call.result?.ok) continue;

    const dbType = dbTypeFromToolName(call.name);
    if (!dbType) continue;

    const qualifiers = extractSqlQualifiers(sql);
    if (!qualifiers) {
      console.warn(`[sql-cache] Could not extract table name from SQL for "${validationType}"`);
      continue;
    }

    const { database: sqlDb, schema: sqlSchema, table: tableName } = qualifiers;

    let columns = [];
    try {
      const tables = await getTables({ search: tableName, activeOnly: true });
      if (tables.length) columns = await fetchColumnsFor(tables[0]);
    } catch (_) {}

    const paramSql = parameterizeSql(sql, {
      databaseName: sqlDb,
      schemaName:   sqlSchema,
      tableName,
      columns,
      validationType,
    });

    if (!isParameterized(paramSql)) {
      console.warn(
        `[sql-cache] Parameterization produced no tokens for "${validationType}"/${dbType}` +
        ` — db=${sqlDb} schema=${sqlSchema} table=${tableName}. Skipping template storage.`
      );
      continue;
    }

    const id = await templateRepo.upsertTemplate({
      validationType,
      databaseType:        dbType,
      transformationLogic: null,
      sqlTemplate:         sql,
      parameterizedSql:    paramSql,
    });

    if (id) {
      stored += 1;
      console.log(
        `[sql-cache] Template stored: type="${validationType}" db="${dbType}"` +
        ` table="${tableName}" id=${id}`
      );
    } else {
      console.log(
        `[sql-cache] Template already exists (ON CONFLICT): type="${validationType}" db="${dbType}"` +
        ` — cache will hit next time`
      );
    }
  }
  return stored;
}

/**
 * Determine which database type is the primary target for a given message.
 */
export function detectDbType(message) {
  if (/SQL\s*SERVER|MSSQL|INSURANCE|T-SQL/i.test(message)) return "mssql";
  return "snowflake";
}
