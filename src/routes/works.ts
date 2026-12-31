import { Router } from "express";
import {
  askPaymentForClientWorks,
  exportAdminWorksExcel,
  getAdminTodayWorks,
  getOfflineOtpStatus,
  getOfflinePaymentPolicy,
  getWorkServices,
  listClientWorks,
  listClientsForWork,
  listMyWorks,
  markOfflinePaidBypass,
  markOfflineWorkPaid,
  markWorkDone,
  registerWork,
  sendOfflinePaymentOtp,
  verifyOfflinePaymentOtp,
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
router.get("/offline/policy", requireEmployeeOrAdmin, getOfflinePaymentPolicy);
router.post("/offline/send-otp", requireEmployeeOrAdmin, sendOfflinePaymentOtp);
router.get("/offline/otp-status/:jobId", requireEmployeeOrAdmin, getOfflineOtpStatus);
router.post("/offline/verify-otp", requireEmployeeOrAdmin, verifyOfflinePaymentOtp);
router.post("/offline/mark-paid-bypass", requireEmployeeOrAdmin, markOfflinePaidBypass);

router.get("/admin/today", requireAdmin, getAdminTodayWorks);
router.get("/admin/export", requireAdmin, exportAdminWorksExcel);
router.post("/admin/ask-payment", requireAdmin, askPaymentForClientWorks);

export default router;
