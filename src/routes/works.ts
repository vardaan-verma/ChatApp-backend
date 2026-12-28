import { Router } from "express";
import {
  askPaymentForClientWorks,
  exportAdminWorksExcel,
  getAdminTodayWorks,
  getWorkServices,
  listClientWorks,
  listClientsForWork,
  listMyWorks,
  markOfflineWorkPaid,
  markWorkDone,
  registerWork,
} from "../controllers/works.js";
import {
  authenticate,
  requireAdmin,
  requireEmployeeOrAdmin,
} from "../middleware/auth.js";

const router = Router();

router.use(authenticate);

router.get("/services", getWorkServices);
router.get("/clients", requireEmployeeOrAdmin, listClientsForWork);
router.get("/client/my", listClientWorks);
router.post("/", requireEmployeeOrAdmin, registerWork);
router.get("/my", requireEmployeeOrAdmin, listMyWorks);
router.patch("/:id/done", requireEmployeeOrAdmin, markWorkDone);
router.patch("/:id/offline-payment", requireEmployeeOrAdmin, markOfflineWorkPaid);

router.get("/admin/today", requireAdmin, getAdminTodayWorks);
router.get("/admin/export", requireAdmin, exportAdminWorksExcel);
router.post("/admin/ask-payment", requireAdmin, askPaymentForClientWorks);

export default router;
