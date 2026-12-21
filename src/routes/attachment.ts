import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { downloadAttachment } from "../controllers/attachment";

const router = Router();

router.use(authenticate);

router.get("/:attachmentId/download", downloadAttachment);

export default router;
