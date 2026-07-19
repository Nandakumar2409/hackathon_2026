import { pool } from "./db.js";
import { cosineSimilarity } from "../services/embedding.service.js";

// Simple table name extractor (inlined to avoid circular import from sql-cache.service)
function extractTableFromText(text) {
  const upper = String(text || "").toUpperCase();
  const STOP = new Set([
    "CHECK","FIND","SHOW","LIST","VALIDATE","DUPLICATE","NULL","DATA",
    "RECORD","COLUMN","TABLE","FROM","WHERE","SELECT","COUNT","ROWS",
    "WITH","HAVE","THAT","THIS","WHICH","WHAT","WHEN","DOES","MISSING",
    "EMPTY","BLANK","USING","LIKE","INTO","ONLY","EACH","BETWEEN",
  ]);
  const words = upper.match(/\b[A-Z][A-Z0-9_]{3,}\b/g) || [];
  return words.find((w) => !STOP.has(w)) || null;
}

/**
 * Find an existing prompt row that is near-identical to the one about to be stored.
 * Used to update rather than insert, keeping the table deduplicated.
 *
 * Rules:
 *  - cosine similarity > 0.92
 *  - same db_type
 *  - same extracted table name (or both have no table name)
 *
 * Checks the last 500 rows for that db_type to keep the query fast.
 */
async function findNearDuplicate(embedding, dbType, originalPrompt) {
  const { rows } = await pool.query(
    `SELECT id, original_prompt, embedding
     FROM prompt_repository
     WHERE embedding IS NOT NULL AND db_type = $1
     ORDER BY created_at DESC
     LIMIT 500`,
    [dbType]
  );
  if (!rows.length) return null;

  const threshold = 0.92;
  const newTable  = extractTableFromText(originalPrompt);

  let best      = null;
  let bestScore = threshold - 0.0001;

  for (const row of rows) {
    const vec = row.embedding;
    if (!Array.isArray(vec) || !vec.length) continue;
    const score = cosineSimilarity(embedding, vec);
    if (score > bestScore) {
      const existingTable = extractTableFromText(row.original_prompt);
      if (newTable === existingTable) {
        best      = { id: row.id, similarity: score };
        bestScore = score;
      }
    }
  }

  return best;
}

export async function storePrompt({
  conversationId, sessionId, originalPrompt, normalizedPrompt,
  intent, validationType, dbType, generatedSql, reusedSql,
  cacheHit, templateId, executionResult, embedding,
}) {
  // Deduplication: update existing near-identical row instead of inserting a new one
  if (embedding && dbType) {
    try {
      const dup = await findNearDuplicate(embedding, dbType, originalPrompt);
      if (dup) {
        await pool.query(
          `UPDATE prompt_repository
           SET generated_sql = COALESCE($1, generated_sql),
               embedding     = $2,
               cache_hit     = $3,
               reused_sql    = $4
           WHERE id = $5`,
          [generatedSql ?? null, embedding, cacheHit ?? false, reusedSql ?? false, dup.id]
        );
        return dup.id;
      }
    } catch (_) {
      // dedup check failed — proceed with insert
    }
  }

  const { rows } = await pool.query(
    `INSERT INTO prompt_repository
       (conversation_id, session_id, original_prompt, normalized_prompt,
        intent, validation_type, db_type, generated_sql, reused_sql,
        cache_hit, template_id, execution_result, embedding)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING id`,
    [
      conversationId ?? null,
      sessionId,
      originalPrompt,
      normalizedPrompt ?? null,
      intent ?? null,
      validationType ?? null,
      dbType ?? null,
      generatedSql ?? null,
      reusedSql ?? false,
      cacheHit ?? false,
      templateId ?? null,
      executionResult ? JSON.stringify(executionResult) : null,
      embedding ?? null,
    ]
  );
  return rows[0].id;
}

/**
 * Find the most semantically similar past prompt for template routing.
 * Requires validation_type AND template_id so the match can route to a cached SQL template.
 */
export async function findSimilarPrompt(embedding, threshold = 0.82) {
  const { rows } = await pool.query(
    `SELECT id, original_prompt, validation_type, generated_sql, template_id, embedding
     FROM prompt_repository
     WHERE embedding        IS NOT NULL
       AND validation_type  IS NOT NULL
       AND template_id      IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 2000`
  );

  if (!rows.length) return null;

  let best      = null;
  let bestScore = threshold - 0.0001;

  for (const row of rows) {
    const vec = row.embedding;
    if (!Array.isArray(vec) || !vec.length) continue;
    const score = cosineSimilarity(embedding, vec);
    if (score > bestScore) {
      best      = { ...row, similarity: score };
      bestScore = score;
    }
  }

  return best;
}

/**
 * Find the most semantically similar past prompt that has stored SQL.
 *
 * Used for Lookup 2 (Prompt SQL Cache): when no template matches, check if a
 * semantically similar question was asked before and reuse its generated SQL
 * (with table substitution if needed).
 *
 * Filters by db_type so that Snowflake SQL is never reused for SQL Server and
 * vice-versa.
 */
export async function findSimilarPromptWithSql(embedding, dbType, threshold = 0.82) {
  const { rows } = await pool.query(
    `SELECT id, original_prompt, generated_sql, db_type, embedding
     FROM prompt_repository
     WHERE embedding     IS NOT NULL
       AND generated_sql IS NOT NULL
       AND db_type       = $1
     ORDER BY created_at DESC
     LIMIT 2000`,
    [dbType]
  );

  if (!rows.length) return null;

  let best      = null;
  let bestScore = threshold - 0.0001;

  for (const row of rows) {
    const vec = row.embedding;
    if (!Array.isArray(vec) || !vec.length) continue;
    const score = cosineSimilarity(embedding, vec);
    if (score > bestScore) {
      best      = { ...row, similarity: score };
      bestScore = score;
    }
  }

  return best;
}

export async function listPrompts({ sessionId, validationType, limit = 100, offset = 0 } = {}) {
  const conditions = [];
  const params     = [];
  let i            = 1;
  if (sessionId)      { conditions.push(`session_id = $${i++}`);      params.push(sessionId); }
  if (validationType) { conditions.push(`validation_type = $${i++}`); params.push(validationType); }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT * FROM prompt_repository ${where} ORDER BY created_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset]
  );
  return rows;
}
