import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { fileUploadRateLimiter } from "../middleware/rateLimit";
import { profileAvatarUpload } from "../middleware/upload";
import {
  deleteMyProfileAvatar,
  uploadMyProfileAvatar,
} from "../controllers/profile";

const router = Router();

router.use(authenticate);

router.put(
  "/avatar",
  fileUploadRateLimiter,
  profileAvatarUpload,
  uploadMyProfileAvatar,
);
router.delete("/avatar", deleteMyProfileAvatar);

export default router;
