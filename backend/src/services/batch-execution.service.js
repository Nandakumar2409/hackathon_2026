/**
 * Batch Execution Service
 *
 * Runs each rule in an execution batch through the full validation pipeline:
 *   1. Resolve validation type (validation-type-resolver)
 *   2. Try SQL template cache (sql-cache.service)
 *   3. On cache miss: invoke LLM (anthropic.service)
 *   4. Persist results to execution_rules
 *
 * Called fire-and-forget from the execution controller.
 */

import * as execRepo   from "../repositories/execution.repository.js";
import { tryServeFromCache, detectDbType } from "./sql-cache.service.js";
import { resolveValidationType }          from "./validation-type-resolver.service.js";
import { answerQuestion }                 from "./anthropic.service.js";
import { extractAndStoreTemplates }       from "./sql-cache.service.js";

export async function executeBatch(batchId) {
  const batch = await execRepo.getBatch(batchId);
  if (!batch) return;

  await execRepo.updateBatch(batchId, { status: "running" });

  const rules = await execRepo.getRulesForBatch(batchId);
  const batchStart = Date.now();
  let successful = 0, failed = 0, skipped = 0;

  for (const rule of rules) {
    if (rule.status === "duplicate" || rule.status === "skipped") {
      skipped++;
      continue;
    }

    const ruleStart   = Date.now();
    const dbType      = detectDbType(rule.rule_description);
    const valType     = resolveValidationType(rule.rule_description);

    await execRepo.updateRule(rule.id, { status: "running", validation_type: valType || null });

    try {
      const cached = await tryServeFromCache(rule.rule_description, dbType);
      if (cached) {
        const duration = Date.now() - ruleStart;
        await execRepo.updateRule(rule.id, {
          status:             "success",
          sql_template_used:  true,
          execution_time_ms:  duration,
          result_data:        JSON.stringify({ answer: cached.answer, fromCache: true }),
        });
        successful++;
      } else {
        const history = [{ role: "user", content: rule.rule_description }];
        const { answer, toolCalls } = await answerQuestion(history);
        const duration = Date.now() - ruleStart;

        extractAndStoreTemplates(rule.rule_description, toolCalls).catch(() => {});

        await execRepo.updateRule(rule.id, {
          status:             "success",
          sql_template_used:  false,
          execution_time_ms:  duration,
          result_data:        JSON.stringify({ answer, fromCache: false }),
        });
        successful++;
      }
    } catch (err) {
      const duration = Date.now() - ruleStart;
      await execRepo.updateRule(rule.id, {
        status:            "failed",
        execution_time_ms: duration,
        error_message:     err.message,
      });
      failed++;
    }
  }

  const totalDuration = Date.now() - batchStart;
  await execRepo.updateBatch(batchId, {
    status:           "complete",
    successful_rules: successful,
    failed_rules:     failed,
    skipped_rules:    skipped,
    total_duration_ms: totalDuration,
    completed_at:     new Date().toISOString(),
  });
}
