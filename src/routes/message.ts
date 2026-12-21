import { Router } from "express";
import { authenticate } from "../middleware/auth.js";
import {
  fileUploadRateLimiter,
  messageRateLimiter,
} from "../middleware/rateLimit.js";
import { optionalAttachmentUpload } from "../middleware/upload.js";
import {
  deleteMessage,
  deleteMessageForMe,
  getMessages,
  markMessagesAsRead,
  sendMessage,
} from "../controllers/message/pgMessageController.js";

const router = Router();

router.use(authenticate);

router.get("/:chatId", messageRateLimiter, getMessages);
router.post(
  "/:chatId",
  messageRateLimiter,
  fileUploadRateLimiter,
  optionalAttachmentUpload,
  sendMessage,
);
router.post("/:chatId/read", messageRateLimiter, markMessagesAsRead);
router.delete("/:chatId/:messageId/me", messageRateLimiter, deleteMessageForMe);
router.delete("/:chatId/:messageId", messageRateLimiter, deleteMessage);

export default router;
