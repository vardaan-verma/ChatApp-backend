import { Router } from "express";
import { authenticate, requireSuperAdmin } from "../middleware/auth.js";
import {
  createAdmin,
  exportSuperAdminWorksExcel,
  factoryResetPlatform,
  listAdmins,
  resetAdminPassword,
  suspendAdmin,
  unsuspendAdmin,
} from "../controllers/superAdmin.js";

const router = Router();

router.use(authenticate, requireSuperAdmin);

router.get("/admins", listAdmins);
router.post("/admins", createAdmin);
router.post("/admins/:id/suspend", suspendAdmin);
router.post("/admins/:id/unsuspend", unsuspendAdmin);
router.post("/admins/:id/reset-password", resetAdminPassword);
router.get("/works/export", exportSuperAdminWorksExcel);
router.post("/factory-reset", factoryResetPlatform);

export default router;
