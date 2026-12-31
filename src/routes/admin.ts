import { Router } from "express";
import {
  createClient,
  deleteClient,
  listClients,
  reactivateClient,
  resetClientPassword,
  ringClient,
  suspendClient,
  updateClientAvatar,
} from "../controllers/admin.js";
import {
  activateQrCode,
  approvePayment,
  archiveQrCode,
  assignPayment,
  cancelPayment,
  correctApprovedPayment,
  deactivateQrCode,
  deleteQrCode,
  listAdminPayments,
  listPaymentAuditLogs,
  listQrCodes,
  updateQrUpiLink,
  uploadQrCode,
} from "../controllers/payment.js";
import { authenticate, requireAdmin } from "../middleware/auth.js";
import {
  connectAdminWhatsappGateway,
  disconnectAdminWhatsappGateway,
  getAdminWhatsappGateway,
  updateAdminWhatsappBypassPolicy,
} from "../controllers/whatsappGateway.js";
import { adminActionRateLimiter } from "../middleware/rateLimit.js";
import { qrImageUpload } from "../middleware/upload.js";

const router = Router();

router.use(authenticate, requireAdmin, adminActionRateLimiter);

router.get("/users", listClients);
router.post("/users", createClient);
router.patch("/users/:id/avatar", updateClientAvatar);
router.patch("/users/:id/suspend", suspendClient);
router.patch("/users/:id/reactivate", reactivateClient);
router.post("/users/:id/reset-password", resetClientPassword);
router.post("/users/:id/ring", ringClient);
router.delete("/users/:id", deleteClient);

// Admin Payment Management
router.get("/payments/qr", listQrCodes);
router.post("/payments/qr", qrImageUpload, uploadQrCode);
router.patch("/payments/qr/:qrId/activate", activateQrCode);
router.patch("/payments/qr/:qrId/deactivate", deactivateQrCode);
router.patch("/payments/qr/:qrId/archive", archiveQrCode);
router.patch("/payments/qr/:qrId/upi-link", updateQrUpiLink);

// Per-Admin WhatsApp OTP Gateway & OTP Bypass Policy
router.get("/whatsapp", getAdminWhatsappGateway);
router.post("/whatsapp/connect", connectAdminWhatsappGateway);
router.post("/whatsapp/disconnect", disconnectAdminWhatsappGateway);
router.patch("/whatsapp/bypass-policy", updateAdminWhatsappBypassPolicy);
router.delete("/payments/qr/:qrId", deleteQrCode);

router.get("/payments", listAdminPayments);
router.get("/payments/audit", listPaymentAuditLogs);
router.post("/payments/assign", assignPayment);
router.patch("/payments/:paymentId/approve", approvePayment);
router.patch("/payments/:paymentId/cancel", cancelPayment);
router.patch("/payments/:paymentId/correct", correctApprovedPayment);

export default router;
