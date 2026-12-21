import { Router } from "express";
import { authenticate } from "../middleware/auth.js";
import { getUserAvatarImage } from "../controllers/profile.js";

const router = Router();

router.use(authenticate);

router.get("/:userId/avatar", getUserAvatarImage);

export default router;
