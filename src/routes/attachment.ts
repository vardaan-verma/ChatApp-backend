import { Router } from "express";
import { authenticate } from "../middleware/auth.js";
import { downloadAttachment } from "../controllers/attachment.js";

const router = Router();

router.use(authenticate);

router.get("/:attachmentId/download", downloadAttachment);

export default router;
