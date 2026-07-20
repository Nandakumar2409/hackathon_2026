import { randomUUID } from "node:crypto";
import { answerQuestion } from "../services/anthropic.service.js";
import { writeAudit } from "../repositories/audit.repository.js";
import * as activityLog from "../services/activity-log.service.js";
import {
  tryServeFromCache,
  extractAndStoreTemplates,
  detectDbType,
  findTableMentionedInMessage,
  extractTableFromMessageText,
} from "../services/sql-cache.service.js";
import { discoverTable } from "../services/schema-discovery.service.js";
import { embed } from "../services/embedding.service.js";
import { resolveValidationType } from "../services/validation-type-resolver.service.js";
import { getColumnsByTableId, getTables } from "../repositories/metadata.repository.js";
import * as convRepo   from "../repositories/conversation.repository.js";
import * as promptRepo from "../repositories/prompt.repository.js";
import { runDdlCheck } from "../services/ddl-check.service.js";
import { runSourceMinusTarget } from "../services/data-verification.service.js";
import { runCdcVerification } from "../services/cdc-verification.service.js";
import {
  searchMappings,
  getMappingDetail,
} from "../services/transformation-metadata.service.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

function deriveTitle(message) {
  const firstLine = message.split(/\r?\n/)[0].trim();
  return firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 77)}…`;
}

function buildAvailableTablesContext(tables) {
  if (!tables.length) return null;
  const grouped = new Map();
  for (const t of tables) {
    const scope = [t.database_name, t.schema_name].filter(Boolean).join(".");
    if (!grouped.has(scope)) grouped.set(scope, []);
    grouped.get(scope).push(t.table_name);
  }
  const lines = ["**Available Tables (from PostgreSQL Metadata Repository — select the most relevant):**"];
  for (const [scope, names] of grouped) {
    lines.push(`\n*${scope}:*`);
    names.forEach((n) => lines.push(`- ${n}`));
  }
  lines.push("\nDo NOT run INFORMATION_SCHEMA queries. Generate SQL using only the tables listed above.");
  return lines.join("\n");
}

/**
 * Build a markdown context block from GitHub-scanned transformation mappings.
 * Injected into the LLM prompt for Transformation Validation and
 * Source vs Target verification requests.
 */
async function buildTransformationMappingContext(tableName) {
  if (!tableName) return null;
  try {
    const mappings = await searchMappings(tableName);
    if (!mappings.length) return null;

    const lines = [
      `**Transformation Mappings (from GitHub repository scan — ${mappings.length} mapping(s) found for \`${tableName}\`):**`,
    ];

    // Enrich up to 5 mappings with column details to stay within token budget
    const toEnrich = mappings.slice(0, 5);
    for (const m of toEnrich) {
      lines.push("");
      lines.push(
        `*File:* \`${m.file_path || m.file_name}\`` +
        (m.repo_name ? `  |  *Repo:* ${m.repo_name}` : "") +
        (m.last_commit_date ? `  |  *Commit:* ${String(m.last_commit_date).slice(0, 10)}` : "")
      );
      lines.push(
        `*Source:* \`${[m.source_database, m.source_schema, m.source_table].filter(Boolean).join(".")}\`` +
        `  →  *Target:* \`${[m.target_database, m.target_schema, m.target_table].filter(Boolean).join(".")}\`` +
        (m.transformation_type ? `  (${m.transformation_type})` : "")
      );

      // Column-level transformations
      let detail;
      try { detail = await getMappingDetail(m.id); } catch (_) {}
      if (detail?.columns?.length) {
        lines.push("*Column mappings:*");
        for (const c of detail.columns.slice(0, 30)) {
          const expr = c.transformation_expression ? ` → \`${c.transformation_expression}\`` : "";
          lines.push(`  - \`${c.source_column || "?"}\` → \`${c.target_column}\`${expr}  (${c.transformation_type || "direct"})`);
        }
        if (detail.columns.length > 30) {
          lines.push(`  - … and ${detail.columns.length - 30} more column(s)`);
        }
      }

      if (m.filters)        lines.push(`*Filters:* ${m.filters}`);
      if (m.business_rules) lines.push(`*Business rules:* ${m.business_rules}`);
    }

    if (mappings.length > 5) {
      lines.push("", `*(${mappings.length - 5} additional mapping(s) omitted for brevity)*`);
    }

    return lines.join("\n");
  } catch (err) {
    console.warn("[chat] GitHub mapping context lookup failed:", err.message);
    return null;
  }
}

function buildMetadataContext(tableRow, columns) {
  const fqn = [tableRow.database_name, tableRow.schema_name, tableRow.table_name]
    .filter(Boolean)
    .join(".");

  const lines = [
    `**Table (from PostgreSQL Metadata Repository):** \`${fqn}\``,
    tableRow.row_count != null ? `**Approximate row count:** ${tableRow.row_count.toLocaleString()}` : null,
    "",
    "**Columns:**",
    ...columns.map((c) => {
      const flags = [
        c.primary_key && "PRIMARY KEY",
        c.foreign_key && "FOREIGN KEY",
        c.unique_key  && "UNIQUE",
        c.nullable === false && "NOT NULL",
      ].filter(Boolean);
      return `- \`${c.column_name}\` ${c.data_type}${flags.length ? ` — ${flags.join(", ")}` : ""}`;
    }),
  ].filter((l) => l !== null);

  return lines.join("\n");
}

// ── Main handler ─────────────────────────────────────────────────────────────

export async function chat(req, res, next) {
  try {
    const message = String(req.body?.message || "").trim();
    if (!message) return res.status(400).json({ error: "message is required" });

    const runId = req.headers["x-activity-run-id"];
    if (runId) activityLog.createRun("AI Chat", runId);

    const sessionId      = String(req.body?.sessionId || randomUUID());
    let   conversationId = req.body?.conversationId || null;

    let conversation = null;
    try {
      if (conversationId) conversation = await convRepo.getConversation(conversationId);
      if (!conversation) {
        conversation = await convRepo.createConversation({ sessionId, title: deriveTitle(message) });
        conversationId = conversation.id;
      }
    } catch (dbErr) {
      console.warn("[chat] Conversation DB unavailable — running stateless:", dbErr.message);
      conversationId = conversationId || randomUUID();
    }

    let dbHistory = [];
    try {
      if (conversation) {
        const msgs = await convRepo.getMessages(conversationId);
        dbHistory = msgs.map(({ role, content }) => ({ role, content }));
      }
    } catch (dbErr) {
      console.warn("[chat] Could not load conversation history:", dbErr.message);
    }

    const dbType = detectDbType(message);

    let messageEmbedding = null;
    try {
      messageEmbedding = await embed(message);
    } catch (embErr) {
      console.warn("[chat] Embedding computation failed (continuing without):", embErr.message);
    }

    // ── Step 1: Try SQL Template Cache ─────────────────────────────────────
    const t0 = Date.now();
    let cacheResult  = null;
    let cacheSteps   = [];
    try {
      const cacheOut = await tryServeFromCache(message, dbType, messageEmbedding);
      cacheResult = cacheOut.result;
      cacheSteps  = cacheOut.processingSteps || [];
    } catch (err) {
      console.warn("[chat] Cache lookup failed (continuing to LLM):", err.message);
    }

    if (cacheResult) {
      const { answer, toolCalls, executionDetails } = cacheResult;
      activityLog.log("cache", "SQL template cache hit — returning cached answer", { templateId: executionDetails.templateId });
      activityLog.completeRun({ source: "cache", templateId: executionDetails.templateId });

      let promptStored = false;
      try {
        await convRepo.addMessage({ conversationId, role: "user", content: message });
        await convRepo.addMessage({
          conversationId, role: "assistant", content: answer,
          fromCache: true, cacheHit: true,
          validationType: executionDetails.validationType, sqlUsed: executionDetails.sqlUsed,
          templateId: executionDetails.templateId, executionTimeMs: executionDetails.executionTimeMs,
          promptStored: true, metadataLookupPerformed: executionDetails.metadataLookupPerformed,
          similarPromptFound: executionDetails.similarPromptFound, newTemplateCreated: false,
          toolCalls, tokenUsage: null,
        });
      } catch (dbErr) {
        console.warn("[chat] Could not persist conversation messages:", dbErr.message);
      }

      try {
        await promptRepo.storePrompt({
          conversationId, sessionId,
          originalPrompt: message, normalizedPrompt: message.toLowerCase().trim(),
          intent: "validation", validationType: executionDetails.validationType,
          dbType, generatedSql: executionDetails.sqlUsed, reusedSql: true, cacheHit: true,
          templateId: executionDetails.templateId, executionResult: { fromCache: true },
          embedding: messageEmbedding,
        });
        promptStored = true;
      } catch (dbErr) {
        console.warn("[chat] Could not store prompt:", dbErr.message);
      }

      const finalDetails = { ...executionDetails, promptStored };
      return res.json({
        conversationId, sessionId, answer, toolCalls,
        fromCache: true, executionDetails: finalDetails,
        processingSteps: cacheSteps,
      });
    }

    // ── Step 2: Cache miss — look up / discover table for LLM metadata injection
    const llmSteps = [...cacheSteps];
    let n = llmSteps.length;
    function pushStep(label, detail, source, status, start, extra = {}) {
      llmSteps.push({ step: ++n, label, detail, source, status, durationMs: Date.now() - start, ...extra });
    }

    let tableRow             = null;
    let tableColumns         = [];
    let metadataLookupPerformed = false;
    let metadataContext      = null;
    let databasesSearched    = [];

    try {
      // 4a: PostgreSQL metadata_tables
      let s = Date.now();
      tableRow = await findTableMentionedInMessage(message);
      pushStep(
        "Table lookup — PostgreSQL metadata_tables",
        tableRow
          ? [tableRow.database_name, tableRow.schema_name, tableRow.table_name].filter(Boolean).join(".")
          : "No match in metadata_tables",
        "metadata_tables",
        tableRow ? "hit" : "miss",
        s
      );

      // 4b: Warehouse discovery if PostgreSQL missed
      if (!tableRow) {
        const nameFromMsg = extractTableFromMessageText(message);
        if (nameFromMsg) {
          s = Date.now();
          databasesSearched = [dbType];
          try {
            tableRow = await discoverTable(nameFromMsg, dbType);
            pushStep(
              `Table lookup — ${dbType} information schema`,
              tableRow
                ? `Discovered "${tableRow.table_name}" from ${dbType} — saved to PostgreSQL`
                : `"${nameFromMsg}" not found in ${dbType} information schema`,
              `warehouse:${dbType}`,
              tableRow ? "hit" : "miss",
              s,
              { databases: databasesSearched }
            );
          } catch (err) {
            pushStep(
              `Table lookup — ${dbType} information schema`,
              err.message,
              `warehouse:${dbType}`,
              "error",
              s,
              { databases: databasesSearched }
            );
          }
        }
      }

      if (tableRow) {
        tableColumns = tableRow.id ? await getColumnsByTableId(tableRow.id) : [];
        metadataContext = buildMetadataContext(tableRow, tableColumns);
        metadataLookupPerformed = true;
        activityLog.log("db", `Metadata context loaded for table "${tableRow.table_name}"`, { table: tableRow.table_name, columns: tableColumns.length });
      } else {
        const allTables = await getTables({ activeOnly: true });
        if (allTables.length) {
          metadataContext = buildAvailableTablesContext(allTables);
          metadataLookupPerformed = true;
          activityLog.log("db", `No specific table matched — injecting ${allTables.length} available tables`, { count: allTables.length });
        }
      }
    } catch (mdErr) {
      console.warn("[chat] Metadata lookup failed (continuing without context):", mdErr.message);
    }

    // ── Error when table not found anywhere ───────────────────────────────────
    // Only block on a missing table when the message is a known DQ validation
    // request (resolveValidationType returns a type). General / informational
    // questions fall through to the LLM with available-tables context instead.
    const dqValidationType = resolveValidationType(message);
    if (!tableRow && dqValidationType && extractTableFromMessageText(message)) {
      const tableName = extractTableFromMessageText(message);
      const dbList    = databasesSearched.length ? databasesSearched.join(", ") : dbType;
      const errorAnswer = [
        `**Table not found: \`${tableName}\`**`,
        "",
        `The application searched for this table in the following locations:`,
        `- PostgreSQL metadata repository (metadata_tables) — no match`,
        `- Warehouse information schema (${dbList}) — no match`,
        "",
        `**Steps taken:**`,
        ...llmSteps.map(st => `${st.step}. ${st.label}: ${st.status === "hit" ? "✓" : "✗"} ${st.detail}`),
        "",
        `Please ensure the table name is correct, or run **↻ Refresh Metadata** on the Metadata Discovery page to scan the warehouse.`,
      ].join("\n");

      let promptStored = false;
      try {
        await convRepo.addMessage({ conversationId, role: "user", content: message });
        await convRepo.addMessage({
          conversationId, role: "assistant", content: errorAnswer,
          fromCache: false, cacheHit: false, validationType: null, sqlUsed: null,
          templateId: null, executionTimeMs: Date.now() - t0, promptStored: false,
          metadataLookupPerformed: false, similarPromptFound: false, newTemplateCreated: false,
          toolCalls: null, tokenUsage: null,
        });
        promptStored = true;
      } catch (_) {}

      return res.json({
        conversationId, sessionId, answer: errorAnswer,
        toolCalls: [], fromCache: false, notFound: true,
        databasesSearched: [dbType],
        executionDetails: {
          cacheHit: false, validationType: null, sqlUsed: null,
          templateId: null, executionTimeMs: Date.now() - t0,
          metadataLookupPerformed: false, similarPromptFound: false,
          newTemplateCreated: false, promptStored,
        },
        processingSteps: llmSteps,
      });
    }

    // ── DDL Check intercept ───────────────────────────────────────────────────
    // Run the deterministic source-vs-target check when a mapping document exists.
    // If no mapping is found (fallbackToLlm === true), skip this block and let the
    // LLM handle the request using the table metadata context already injected below.
    if (dqValidationType === "DDL Check" && tableRow) {
      let ddlResult;
      try {
        ddlResult = await runDdlCheck(tableRow, dbType);
      } catch (err) {
        ddlResult = { ok: false, answer: `**DDL Check error:** ${err.message}` };
      }

      // No mapping found — fall through to LLM for structural analysis
      if (ddlResult.fallbackToLlm) {
        activityLog.log("db", `DDL Check: no mapping found for "${tableRow.table_name}" — falling back to LLM structural analysis`);
        // continue to LLM path below
      } else {
        const ddlAnswer = ddlResult.answer;

        let promptStored = false;
        try {
          await convRepo.addMessage({ conversationId, role: "user", content: message });
          await convRepo.addMessage({
            conversationId, role: "assistant", content: ddlAnswer,
            fromCache: false, cacheHit: false, validationType: "DDL Check",
            sqlUsed: null, templateId: null, executionTimeMs: Date.now() - t0,
            promptStored: true, metadataLookupPerformed,
            similarPromptFound: false, newTemplateCreated: false,
            toolCalls: [], tokenUsage: null,
          });
        } catch (dbErr) {
          console.warn("[chat] Could not persist DDL Check conversation messages:", dbErr.message);
        }

        try {
          await promptRepo.storePrompt({
            conversationId, sessionId,
            originalPrompt: message, normalizedPrompt: message.toLowerCase().trim(),
            intent: "validation", validationType: "DDL Check",
            dbType, generatedSql: null,
            reusedSql: false, cacheHit: false, templateId: null,
            executionResult: { fromDdlCheck: true },
            embedding: messageEmbedding,
          });
          promptStored = true;
        } catch (dbErr) {
          console.warn("[chat] Could not store DDL Check prompt:", dbErr.message);
        }

        return res.json({
          conversationId, sessionId,
          answer: ddlAnswer, toolCalls: [],
          fromCache: false,
          executionDetails: {
            cacheHit: false, validationType: "DDL Check", sqlUsed: null,
            templateId: null, executionTimeMs: Date.now() - t0,
            metadataLookupPerformed, similarPromptFound: false,
            newTemplateCreated: false, promptStored,
          },
          processingSteps: llmSteps,
        });
      }
    }

    // ── Source Minus Target intercept ────────────────────────────────────────
    // Runs a deterministic row-level comparison when the user asks to verify
    // records in a target table against its source (source minus target).
    // If no mapping document is found (fallbackToLlm === true), skip this block
    // and fall through to the LLM for a best-effort SQL-based comparison.
    if (dqValidationType === "Source Minus Target" && tableRow) {
      let smtResult;
      try {
        smtResult = await runSourceMinusTarget(tableRow, dbType);
      } catch (err) {
        smtResult = { ok: false, answer: `**Source Minus Target error:** ${err.message}` };
      }

      // No mapping found — fall through to LLM
      if (smtResult.fallbackToLlm) {
        activityLog.log("db", `[SMT] No mapping found for "${tableRow.table_name}" — falling back to LLM`);
        // continue to LLM path below
      } else {
        const smtAnswer = smtResult.answer;

        let promptStored = false;
        try {
          await convRepo.addMessage({ conversationId, role: "user", content: message });
          await convRepo.addMessage({
            conversationId, role: "assistant", content: smtAnswer,
            fromCache: false, cacheHit: false, validationType: "Source Minus Target",
            sqlUsed: null, templateId: null, executionTimeMs: Date.now() - t0,
            promptStored: true, metadataLookupPerformed,
            similarPromptFound: false, newTemplateCreated: false,
            toolCalls: [], tokenUsage: null,
          });
        } catch (dbErr) {
          console.warn("[chat] Could not persist Source Minus Target messages:", dbErr.message);
        }

        try {
          await promptRepo.storePrompt({
            conversationId, sessionId,
            originalPrompt: message, normalizedPrompt: message.toLowerCase().trim(),
            intent: "validation", validationType: "Source Minus Target",
            dbType, generatedSql: null,
            reusedSql: false, cacheHit: false, templateId: null,
            executionResult: { fromSourceMinusTarget: true },
            embedding: messageEmbedding,
          });
          promptStored = true;
        } catch (dbErr) {
          console.warn("[chat] Could not store Source Minus Target prompt:", dbErr.message);
        }

        return res.json({
          conversationId, sessionId,
          answer: smtAnswer, toolCalls: [],
          fromCache: false,
          executionDetails: {
            cacheHit: false, validationType: "Source Minus Target", sqlUsed: null,
            templateId: null, executionTimeMs: Date.now() - t0,
            metadataLookupPerformed, similarPromptFound: false,
            newTemplateCreated: false, promptStored,
          },
          processingSteps: llmSteps,
        });
      }
    }

    // ── CDC / Incremental Load Verification intercept ─────────────────────────
    // Runs a deterministic watermark-based incremental load check when the user
    // asks to verify CDC or incremental records against a target table.
    // Falls through to LLM if no mapping document is found or watermark column
    // cannot be resolved.
    if (dqValidationType === "CDC Validation" && tableRow) {
      let cdcResult;
      try {
        cdcResult = await runCdcVerification(tableRow, dbType);
      } catch (err) {
        cdcResult = { ok: false, answer: `**CDC Verification error:** ${err.message}` };
      }

      // No mapping or watermark found — fall through to LLM
      if (cdcResult.fallbackToLlm) {
        activityLog.log("db", `[CDC] Falling back to LLM for "${tableRow.table_name}": ${cdcResult.answer}`);
        // continue to LLM path below — GitHub mapping context will still be injected
      } else {
        const cdcAnswer = cdcResult.answer;

        let promptStored = false;
        try {
          await convRepo.addMessage({ conversationId, role: "user", content: message });
          await convRepo.addMessage({
            conversationId, role: "assistant", content: cdcAnswer,
            fromCache: false, cacheHit: false, validationType: "CDC Validation",
            sqlUsed: null, templateId: null, executionTimeMs: Date.now() - t0,
            promptStored: true, metadataLookupPerformed,
            similarPromptFound: false, newTemplateCreated: false,
            toolCalls: [], tokenUsage: null,
          });
        } catch (dbErr) {
          console.warn("[chat] Could not persist CDC Verification messages:", dbErr.message);
        }

        try {
          await promptRepo.storePrompt({
            conversationId, sessionId,
            originalPrompt: message, normalizedPrompt: message.toLowerCase().trim(),
            intent: "validation", validationType: "CDC Validation",
            dbType, generatedSql: null,
            reusedSql: false, cacheHit: false, templateId: null,
            executionResult: { fromCdcVerification: true },
            embedding: messageEmbedding,
          });
          promptStored = true;
        } catch (dbErr) {
          console.warn("[chat] Could not store CDC Verification prompt:", dbErr.message);
        }

        return res.json({
          conversationId, sessionId,
          answer: cdcAnswer, toolCalls: [],
          fromCache: false,
          executionDetails: {
            cacheHit: false, validationType: "CDC Validation", sqlUsed: null,
            templateId: null, executionTimeMs: Date.now() - t0,
            metadataLookupPerformed, similarPromptFound: false,
            newTemplateCreated: false, promptStored,
          },
          processingSteps: llmSteps,
        });
      }
    }

    // ── Invoke LLM ────────────────────────────────────────────────────────────

    // For transformation and source-vs-target queries, inject GitHub mapping context
    // so the LLM knows the column-level transformation logic scanned from the repo.
    const GITHUB_CONTEXT_TYPES = new Set([
      "Transformation Validation",
      "Record Count Validation",
      "DDL Check",            // DDL fallback path (no mapping doc but LLM analysis)
      "Consistency Check",
      "CDC Validation",
      "Source Minus Target",  // SMT fallback path (no mapping doc — LLM SQL comparison)
    ]);

    let githubMappingContext = null;
    if (GITHUB_CONTEXT_TYPES.has(dqValidationType) || (!dqValidationType && tableRow)) {
      const lookupName = tableRow?.table_name || extractTableFromMessageText(message);
      if (lookupName) {
        let gs = Date.now();
        githubMappingContext = await buildTransformationMappingContext(lookupName);
        pushStep(
          "GitHub mapping context",
          githubMappingContext
            ? `Transformation mappings injected for "${lookupName}"`
            : `No GitHub mappings found for "${lookupName}"`,
          "transformation_mappings",
          githubMappingContext ? "hit" : "miss",
          gs
        );
        if (githubMappingContext) {
          activityLog.log("repo", `GitHub transformation context loaded for "${lookupName}"`, { table: lookupName });
        }
      }
    }

    // Build the enriched message: base metadata + GitHub mapping context (when available)
    const contextParts = [message];
    if (metadataContext)      contextParts.push("---", metadataContext);
    if (githubMappingContext) contextParts.push("---", githubMappingContext);
    const enrichedMessage = contextParts.length > 1
      ? contextParts.join("\n\n")
      : message;

    const history = [...dbHistory, { role: "user", content: enrichedMessage }];

    let s = Date.now();
    const { answer, toolCalls, usage } = await answerQuestion(history);
    pushStep(
      "LLM invocation",
      `Generated answer — ${toolCalls.length} tool call(s), ${(usage?.inputTokens || 0).toLocaleString()} input tokens`,
      "anthropic",
      "hit",
      s
    );

    const validationType  = resolveValidationType(message);
    const firstSql        = toolCalls.find((tc) => tc.input?.sql)?.input?.sql || null;
    const executionTimeMs = Date.now() - t0;

    let newTemplateCreated = false;
    try {
      const count = await extractAndStoreTemplates(message, toolCalls);
      newTemplateCreated = count > 0;
    } catch (err) {
      console.warn("[chat] Template extraction failed:", err.message);
    }

    if (newTemplateCreated) {
      pushStep("SQL template stored", `Template cached for type "${validationType}"`, "validation_sql_templates", "hit", Date.now());
    }

    let promptStored = false;
    try {
      await convRepo.addMessage({ conversationId, role: "user", content: message });
      await convRepo.addMessage({
        conversationId, role: "assistant", content: answer,
        fromCache: false, cacheHit: false, validationType,
        sqlUsed: firstSql, templateId: null, executionTimeMs,
        promptStored: true, metadataLookupPerformed,
        similarPromptFound: false, newTemplateCreated,
        toolCalls, tokenUsage: usage,
      });
    } catch (dbErr) {
      console.warn("[chat] Could not persist conversation messages:", dbErr.message);
    }

    try {
      await promptRepo.storePrompt({
        conversationId, sessionId,
        originalPrompt: message, normalizedPrompt: message.toLowerCase().trim(),
        intent: validationType ? "validation" : "general",
        validationType, dbType, generatedSql: firstSql,
        reusedSql: false, cacheHit: false, templateId: null,
        executionResult: { fromLLM: true, usage },
        embedding: messageEmbedding,
      });
      promptStored = true;
    } catch (dbErr) {
      console.warn("[chat] Could not store prompt:", dbErr.message);
    }

    const executionDetails = {
      cacheHit: false, validationType, sqlUsed: firstSql,
      templateId: null, executionTimeMs, metadataLookupPerformed,
      similarPromptFound: false, newTemplateCreated, promptStored,
      tokenUsage: usage,
    };

    res.json({
      conversationId, sessionId, answer, toolCalls, usage,
      executionDetails, processingSteps: llmSteps,
    });

    writeAudit({ sessionId, question: message, answer, toolCalls })
      .catch((err) => console.warn("[chat] Audit write failed:", err.message));

  } catch (error) {
    let msg = error?.message || "The request could not be completed.";
    if (
      msg === "Connection error." ||
      msg.includes("ECONNREFUSED") ||
      msg.includes("fetch failed") ||
      error?.name === "APIConnectionError"
    ) {
      const proxy = process.env.ANTHROPIC_BASE_URL || "the Anthropic API";
      msg = `AI service is unreachable — cannot connect to ${proxy}. Make sure the CodeMie proxy is running and ANTHROPIC_BASE_URL is set correctly in backend/.env.`;
    }
    activityLog.log("error", `AI chat failed: ${msg}`);
    activityLog.failRun(error, "Check the AI service is reachable and your API key is valid.");
    return next(Object.assign(new Error(msg), { statusCode: error?.statusCode || 503 }));
  }
}
