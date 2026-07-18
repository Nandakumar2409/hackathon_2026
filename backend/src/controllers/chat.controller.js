import { randomUUID } from "node:crypto";
import { answerQuestion } from "../services/anthropic.service.js";
import { writeAudit } from "../repositories/audit.repository.js";
import {
  tryServeFromCache,
  extractAndStoreTemplates,
  detectDbType,
} from "../services/sql-cache.service.js";

const conversations = new Map();

export async function chat(req, res, next) {
  try {
    const message   = String(req.body?.message || "").trim();
    if (!message) return res.status(400).json({ error: "message is required" });

    const sessionId = String(req.body?.sessionId || randomUUID());
    const history   = conversations.get(sessionId) || [];

    // ── Step 1: Try SQL Template Cache ──────────────────────────────────────
    const dbType  = detectDbType(message);
    let cached = null;
    try {
      cached = await tryServeFromCache(message, dbType);
    } catch (err) {
      console.warn("Cache lookup failed (continuing to LLM):", err.message);
    }

    if (cached) {
      history.push({ role: "user", content: message });
      history.push({ role: "assistant", content: cached.answer });
      conversations.set(sessionId, history);

      res.json({ sessionId, answer: cached.answer, toolCalls: cached.toolCalls, fromCache: true });

      writeAudit({ sessionId, question: message, answer: cached.answer, toolCalls: cached.toolCalls })
        .catch((err) => console.warn("Audit write failed:", err.message));

      return;
    }

    // ── Step 2: Cache miss — invoke LLM ────────────────────────────────────
    history.push({ role: "user", content: message });
    const { answer, toolCalls } = await answerQuestion(history);
    history.push({ role: "assistant", content: answer });
    conversations.set(sessionId, history);

    res.json({ sessionId, answer, toolCalls });

    // ── Step 3: Post-process — extract & store templates (non-blocking) ────
    extractAndStoreTemplates(message, toolCalls)
      .catch((err) => console.warn("Template extraction failed:", err.message));

    writeAudit({ sessionId, question: message, answer, toolCalls })
      .catch((err) => console.warn("Audit write failed:", err.message));

  } catch (error) {
    return next(error);
  }
}
