import { Router } from "express";
import { getMe, login, logout } from "../controllers/auth.js";
import { authenticate } from "../middleware/auth.js";
import { loginRateLimiter } from "../middleware/rateLimit.js";

const router = Router();

router.post("/login", loginRateLimiter, login);
router.post("/logout", logout);
router.get("/me", authenticate, getMe);

export default router;
