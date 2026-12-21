import { Router } from "express";
import { authenticate } from "../middleware/auth.js";
import { fileUploadRateLimiter } from "../middleware/rateLimit.js";
import { profileAvatarUpload } from "../middleware/upload.js";
import {
  deleteMyProfileAvatar,
  uploadMyProfileAvatar,
} from "../controllers/profile.js";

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
