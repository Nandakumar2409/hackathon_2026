import { pool } from "./db.js";

export async function createConversation({ sessionId, title = "New Conversation" }) {
  const { rows } = await pool.query(
    `INSERT INTO conversations (session_id, title) VALUES ($1, $2) RETURNING *`,
    [sessionId, title]
  );
  return rows[0];
}

/**
 * List conversations for a session, optionally filtered by a search string.
 * Searches both conversation title (ILIKE) and message content (ILIKE).
 */
export async function listConversations(sessionId, search, limit = 50) {
  if (search && search.trim()) {
    const pattern = `%${search.trim()}%`;
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (c.id)
              c.id, c.session_id, c.title, c.created_at, c.updated_at,
              COUNT(m.id) OVER (PARTITION BY c.id)::int AS message_count
       FROM conversations c
       LEFT JOIN conversation_messages m ON m.conversation_id = c.id
       WHERE c.session_id = $1
         AND (
           c.title   ILIKE $2
           OR m.content ILIKE $2
         )
       ORDER BY c.id, c.updated_at DESC
       LIMIT $3`,
      [sessionId, pattern, limit]
    );
    // Re-sort by updated_at descending after DISTINCT ON
    rows.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
    return rows;
  }

  const { rows } = await pool.query(
    `SELECT c.id, c.session_id, c.title, c.created_at, c.updated_at,
            COUNT(m.id)::int AS message_count
     FROM conversations c
     LEFT JOIN conversation_messages m ON m.conversation_id = c.id
     WHERE c.session_id = $1
     GROUP BY c.id
     ORDER BY c.updated_at DESC
     LIMIT $2`,
    [sessionId, limit]
  );
  return rows;
}

export async function getConversation(id) {
  const { rows } = await pool.query(`SELECT * FROM conversations WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function getMessages(conversationId) {
  const { rows } = await pool.query(
    `SELECT * FROM conversation_messages WHERE conversation_id = $1 ORDER BY id ASC`,
    [conversationId]
  );
  return rows;
}

export async function addMessage({
  conversationId, role, content,
  fromCache, cacheHit, validationType, sqlUsed, templateId,
  executionTimeMs, promptStored, metadataLookupPerformed,
  similarPromptFound, newTemplateCreated, toolCalls, tokenUsage,
}) {
  const { rows } = await pool.query(
    `INSERT INTO conversation_messages
       (conversation_id, role, content, from_cache, cache_hit, validation_type,
        sql_used, template_id, execution_time_ms, prompt_stored,
        metadata_lookup_performed, similar_prompt_found, new_template_created,
        tool_calls, token_usage)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING id`,
    [
      conversationId, role, content,
      fromCache ?? null, cacheHit ?? null, validationType ?? null,
      sqlUsed ?? null, templateId ?? null, executionTimeMs ?? null,
      promptStored ?? null, metadataLookupPerformed ?? null,
      similarPromptFound ?? null, newTemplateCreated ?? null,
      toolCalls  ? JSON.stringify(toolCalls)  : null,
      tokenUsage ? JSON.stringify(tokenUsage) : null,
    ]
  );
  await pool.query(
    `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
    [conversationId]
  );
  return rows[0].id;
}

export async function updateTitle(id, title) {
  await pool.query(
    `UPDATE conversations SET title = $2, updated_at = NOW() WHERE id = $1`,
    [id, title]
  );
}

export async function deleteConversation(id) {
  await pool.query(`DELETE FROM conversations WHERE id = $1`, [id]);
}
