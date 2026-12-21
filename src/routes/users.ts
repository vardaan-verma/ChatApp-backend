import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { getUserAvatarImage } from "../controllers/profile";

const router = Router();

router.use(authenticate);

router.get("/:userId/avatar", getUserAvatarImage);

export default router;
