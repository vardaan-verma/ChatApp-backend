import { Router } from "express";
import { authenticate } from "../middleware/auth.js";
import {
  registerFcmToken,
  unregisterFcmToken,
} from "../controllers/notifications.js";

const router = Router();

router.use(authenticate);

router.post("/token", registerFcmToken);
router.delete("/token", unregisterFcmToken);

export default router;
