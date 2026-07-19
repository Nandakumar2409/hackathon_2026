import * as convRepo   from "../repositories/conversation.repository.js";
import * as promptRepo from "../repositories/prompt.repository.js";

export async function listConversations(req, res, next) {
  try {
    const { sessionId, search } = req.query;
    if (!sessionId) return res.status(400).json({ error: "sessionId is required" });
    const convs = await convRepo.listConversations(sessionId, search || null);
    res.json({ data: convs });
  } catch (err) { next(err); }
}

export async function createConversation(req, res, next) {
  try {
    const { sessionId, title } = req.body;
    if (!sessionId) return res.status(400).json({ error: "sessionId is required" });
    const conv = await convRepo.createConversation({ sessionId, title });
    res.status(201).json({ data: conv });
  } catch (err) { next(err); }
}

export async function getConversationMessages(req, res, next) {
  try {
    const { id } = req.params;
    const conv = await convRepo.getConversation(id);
    if (!conv) return res.status(404).json({ error: "Conversation not found" });
    const messages = await convRepo.getMessages(id);
    res.json({ data: { conversation: conv, messages } });
  } catch (err) { next(err); }
}

export async function updateConversation(req, res, next) {
  try {
    const { id } = req.params;
    const { title } = req.body;
    if (!title) return res.status(400).json({ error: "title is required" });
    const conv = await convRepo.getConversation(id);
    if (!conv) return res.status(404).json({ error: "Conversation not found" });
    await convRepo.updateTitle(id, title);
    res.json({ data: { id, title } });
  } catch (err) { next(err); }
}

export async function deleteConversation(req, res, next) {
  try {
    const { id } = req.params;
    await convRepo.deleteConversation(id);
    res.json({ data: { deleted: id } });
  } catch (err) { next(err); }
}

export async function listPrompts(req, res, next) {
  try {
    const { sessionId, validationType, limit = 100, offset = 0 } = req.query;
    const prompts = await promptRepo.listPrompts({
      sessionId:      sessionId || undefined,
      validationType: validationType || undefined,
      limit:          Number(limit),
      offset:         Number(offset),
    });
    res.json({ data: prompts });
  } catch (err) { next(err); }
}
