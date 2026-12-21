import { Router } from "express";
import { getMe, login, logout } from "../controllers/auth";
import { authenticate } from "../middleware/auth";
import { loginRateLimiter } from "../middleware/rateLimit";

const router = Router();

router.post("/login", loginRateLimiter, login);
router.post("/logout", logout);
router.get("/me", authenticate, getMe);

export default router;
