import { Router } from "express";
import { authenticate } from "../middleware/auth.js";
import {
  getActiveQr,
  getMyPaymentHistory,
  getMyPaymentSummary,
  getQrImage,
} from "../controllers/payment.js";

const router = Router();

router.use(authenticate);

router.get("/active-qr", getActiveQr);
router.get("/qr/:qrId/image", getQrImage);
router.get("/my", getMyPaymentSummary);
router.get("/my/history", getMyPaymentHistory);

export default router;
