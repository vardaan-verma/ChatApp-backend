import { Router } from "express";
import { authenticate, requireAdmin } from "../middleware/auth.js";
import { chatCreationRateLimiter } from "../middleware/rateLimit.js";
import {
  addGroupMembers,
  createGroupConversation,
  deleteConversation,
  deleteConversationForMe,
  getConversationById,
  getOrCreateDirectConversation,
  listConversations,
  removeGroupMember,
  ringConversation,
  updateGroupConversation,
} from "../controllers/chat/pgChatController.js";

const router = Router();

router.use(authenticate);

// List conversations (all for ADMIN; only member conversations for CLIENT)
router.get("/", listConversations);

// Direct 1-on-1 conversation (ADMIN <-> CLIENT only)
router.post("/", chatCreationRateLimiter, getOrCreateDirectConversation);
router.post("/direct", chatCreationRateLimiter, getOrCreateDirectConversation);

// Admin-only group management
router.post(
  "/group",
  requireAdmin,
  chatCreationRateLimiter,
  createGroupConversation,
);
router.patch("/group/:chatId", requireAdmin, updateGroupConversation);
router.post("/group/:chatId/members", requireAdmin, addGroupMembers);
router.delete(
  "/group/:chatId/members/:userId",
  requireAdmin,
  removeGroupMember,
);

// Single conversation details, ring, per-user delete, & admin-only global deletion
router.post("/:chatId/ring", requireAdmin, ringConversation);
router.get("/chat/:chatId", getConversationById);
router.delete("/:chatId/me", deleteConversationForMe);
router.delete("/chat/:chatId", requireAdmin, deleteConversation);
router.delete("/group/:chatId", requireAdmin, deleteConversation);
router.delete("/:chatId", requireAdmin, deleteConversation);
router.get("/:chatId", getConversationById);

export default router;
