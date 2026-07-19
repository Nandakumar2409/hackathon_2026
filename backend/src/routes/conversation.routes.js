import { Router } from "express";
import {
  listConversations,
  createConversation,
  getConversationMessages,
  updateConversation,
  deleteConversation,
  listPrompts,
} from "../controllers/conversation.controller.js";

export const conversationRouter = Router();

conversationRouter.get("/",                         listConversations);
conversationRouter.post("/",                        createConversation);
conversationRouter.get("/:id/messages",             getConversationMessages);
conversationRouter.patch("/:id",                    updateConversation);
conversationRouter.delete("/:id",                   deleteConversation);
conversationRouter.get("/prompts/repository",       listPrompts);
