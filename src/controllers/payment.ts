import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import type { Server as SocketIOServer } from "socket.io";
import { Prisma } from "@prisma/client";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { ChatEventEnum } from "../utils/constants.js";
import { assertValidUuid, userRoom } from "../utils/conversationAuth.js";
import { getStorageProvider } from "../services/storage/index.js";
import { sanitizeFilename, validateUploadedFile } from "../utils/fileValidation.js";
import { MAX_QR_IMAGE_BYTES, parseInrAmount } from "../utils/paymentValidation.js";
import { sendPushToUsers } from "../services/fcm.js";

function sanitizeUpiLink(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 1024) {
    throw new ApiError(400, "UPI link must be 1024 characters or fewer.");
  }
  if (/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z0-9.\-]{2,64}$/.test(trimmed)) {
    return `upi://pay?pa=${trimmed}&pn=InsureTalk&cu=INR`;
  }
  if (!/^(upi|https):\/\//i.test(trimmed)) {
    throw new ApiError(
      400,
      "UPI link must start with upi://, https://, or be a valid UPI ID (e.g. name@bank).",
    );
  }
  return trimmed;
}

function serializeQr(
  qr: {
    id: string;
    label: string;
    upiLink?: string | null;
    mimeType: string;
    sizeBytes: number;
    isActive: boolean;
    isArchived: boolean;
    archivedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    _count?: { paymentRequests: number };
  },
  includeLabel = true,
) {
  return {
    id: qr.id,
    label: includeLabel ? qr.label : "",
    upiLink: qr.upiLink ?? null,
    mimeType: qr.mimeType,
    sizeBytes: qr.sizeBytes,
    isActive: qr.isActive,
    isArchived: qr.isArchived,
    archivedAt: qr.archivedAt,
    createdAt: qr.createdAt,
    updatedAt: qr.updatedAt,
    imagePath: `/api/v1/payments/qr/${qr.id}/image`,
    referencedCount: qr._count?.paymentRequests ?? 0,
  };
}

export function serializePayment(p: {
  id: string;
  clientId: string | null;
  clientUserIdSnapshot: string;
  clientDisplayNameSnapshot: string | null;
  amountInr: Prisma.Decimal;
  remarks?: string | null;
  status: "PENDING" | "PAID" | "CANCELLED";
  qrCodeId: string | null;
  replacedById: string | null;
  approvedAt: Date | null;
  approvedById: string | null;
  approvedByName: string | null;
  cancelledAt: Date | null;
  cancelledById: string | null;
  cancelledByName: string | null;
  createdAt: Date;
  updatedAt: Date;
  client?: {
    id: string;
    userId: string;
    displayName: string | null;
    avatarId: string | null;
  } | null;
  qrCode?: {
    id: string;
    label: string;
    isActive: boolean;
  } | null;
}) {
  return {
    id: p.id,
    clientId: p.clientId,
    clientUserId: p.client?.userId || p.clientUserIdSnapshot,
    clientDisplayName:
      p.client?.displayName ||
      p.clientDisplayNameSnapshot ||
      p.client?.userId ||
      p.clientUserIdSnapshot,
    clientAvatarId: p.client?.avatarId || null,
    amountInr: p.amountInr.toFixed(2),
    remarks: p.remarks ?? null,
    status: p.status,
    qrCodeId: p.qrCodeId,
    qrLabel: p.qrCode?.label || null,
    replacedById: p.replacedById,
    approvedAt: p.approvedAt,
    approvedById: p.approvedById,
    approvedByName: p.approvedByName,
    cancelledAt: p.cancelledAt,
    cancelledById: p.cancelledById,
    cancelledByName: p.cancelledByName,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export const paymentInclude = {
  client: {
    select: {
      id: true,
      userId: true,
      displayName: true,
      avatarId: true,
    },
  },
  qrCode: {
    select: {
      id: true,
      label: true,
      isActive: true,
    },
  },
};

export function emitPaymentUpdate(
  req: Request,
  clientId: string | null,
  eventType: string,
  payment: ReturnType<typeof serializePayment>,
): void {
  const io = req.app.get("io") as SocketIOServer | undefined;
  if (io) {
    const payload = { eventType, payment };
    if (clientId) {
      io.to(userRoom(clientId)).emit(ChatEventEnum.PAYMENT_UPDATED_EVENT, payload);
    }
    io.to("admins").emit(ChatEventEnum.PAYMENT_UPDATED_EVENT, payload);
  }

  if (clientId) {
    const title =
      eventType === "PAYMENT_APPROVED"
        ? "Payment Approved"
        : eventType === "PAYMENT_CANCELLED"
          ? "Payment Request Cancelled"
          : "New Payment Request";
    const body =
      eventType === "PAYMENT_APPROVED"
        ? `Your payment of ₹${payment.amountInr} has been verified.`
        : eventType === "PAYMENT_CANCELLED"
          ? `Your payment request of ₹${payment.amountInr} was cancelled.`
          : `You have a new assigned payment of ₹${payment.amountInr}.`;
    void sendPushToUsers([clientId], {
      title,
      body,
      data: { type: "payment", paymentId: payment.id },
    });
  }
}

function emitQrUpdate(
  req: Request,
  eventType: string,
  activeQr: ReturnType<typeof serializeQr> | null,
): void {
  const io = req.app.get("io") as SocketIOServer | undefined;
  if (!io) return;
  io.emit(ChatEventEnum.PAYMENT_QR_UPDATED_EVENT, {
    eventType,
    activeQr,
  });
}

// ======================= ADMIN QR CODE ENDPOINTS =======================

export const uploadQrCode = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const storage = getStorageProvider();
  let uploadedKey: string | null = null;

  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const file = req.file;
    if (!file) {
      throw new ApiError(400, "QR code image file is required.");
    }
    if (file.size > MAX_QR_IMAGE_BYTES) {
      throw new ApiError(413, "QR image exceeds maximum allowed size of 5 MiB.");
    }

    const validated = validateUploadedFile(file);
    if (!validated.isSafeImage) {
      throw new ApiError(
        400,
        "Only PNG, JPEG, or WEBP QR code images are allowed.",
      );
    }

    const rawLabel =
      typeof req.body?.label === "string" ? req.body.label.trim() : "";
    const label = (rawLabel || validated.originalName || "Payment QR").slice(
      0,
      120,
    );
    const upiLink = sanitizeUpiLink(req.body?.upiLink);
    const activateImmediately =
      req.body?.activate === true || req.body?.activate === "true";

    const storageKey = `qr/${crypto.randomUUID()}`;
    await storage.putObject({
      key: storageKey,
      buffer: file.buffer,
      contentType: validated.mimeType,
    });
    uploadedKey = storageKey;

    const created = await prisma.$transaction(
      async (tx) => {
        if (activateImmediately) {
          await tx.paymentQRCode.updateMany({
            where: { isActive: true },
            data: { isActive: false },
          });
        }

        const qr = await tx.paymentQRCode.create({
          data: {
            label,
            upiLink,
            storageKey,
            storageProvider: storage.providerType,
            mimeType: validated.mimeType,
            sizeBytes: validated.sizeBytes,
            isActive: activateImmediately,
            isArchived: false,
            createdById: req.user!.id,
          },
          include: {
            _count: { select: { paymentRequests: true } },
          },
        });

        await tx.paymentAuditLog.create({
          data: {
            action: "QR_UPLOADED",
            actorId: req.user!.id,
            actorUserId: req.user!.userId,
            qrCodeId: qr.id,
            details: `Uploaded QR "${qr.label}" (${validated.mimeType}, ${validated.sizeBytes} bytes)${activateImmediately ? " and activated" : ""}`,
          },
        });

        if (activateImmediately) {
          await tx.paymentAuditLog.create({
            data: {
              action: "QR_ACTIVATED",
              actorId: req.user!.id,
              actorUserId: req.user!.userId,
              qrCodeId: qr.id,
              details: `Activated QR "${qr.label}"`,
            },
          });
        }

        return qr;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    const formatted = serializeQr(created);
    if (activateImmediately) {
      emitQrUpdate(req, "QR_ACTIVATED", formatted);
    }

    res
      .status(201)
      .json(new ApiResponse(201, { qrCode: formatted }, "QR code uploaded."));
  } catch (error) {
    if (uploadedKey) {
      await storage.deleteObject(uploadedKey).catch(() => {});
    }
    const errCode = (error as { code?: string })?.code;
    if (errCode === "P2034" || errCode === "P2002") {
      return next(
        new ApiError(
          409,
          "Concurrent QR activation conflict. Please retry.",
        ),
      );
    }
    next(error);
  }
};

export const listQrCodes = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const qrs = await prisma.paymentQRCode.findMany({
      where: req.user?.role === "ADMIN" ? { createdById: req.user.id } : undefined,
      orderBy: [{ isActive: "desc" }, { isArchived: "asc" }, { createdAt: "desc" }],
      include: {
        _count: { select: { paymentRequests: true } },
      },
    });

    res.status(200).json(
      new ApiResponse(
        200,
        { qrCodes: qrs.map((q) => serializeQr(q)) },
        "Payment QR codes listed.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const activateQrCode = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { qrId } = req.params;
    assertValidUuid(qrId, "QR ID");

    const updated = await prisma.$transaction(
      async (tx) => {
        const target = await tx.paymentQRCode.findUnique({
          where: { id: qrId },
        });
        if (!target || (req.user!.role === "ADMIN" && target.createdById !== req.user!.id)) {
          throw new ApiError(404, "Payment QR code not found.");
        }

        await tx.paymentQRCode.updateMany({
          where: { isActive: true, createdById: req.user!.id, id: { not: qrId } },
          data: { isActive: false },
        });

        const qr = await tx.paymentQRCode.update({
          where: { id: qrId },
          data: {
            isActive: true,
            isArchived: false,
            archivedAt: null,
          },
          include: {
            _count: { select: { paymentRequests: true } },
          },
        });

        await tx.paymentAuditLog.create({
          data: {
            action: "QR_ACTIVATED",
            actorId: req.user!.id,
            actorUserId: req.user!.userId,
            qrCodeId: qr.id,
            details: `Activated QR "${qr.label}"`,
          },
        });

        return qr;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    const formatted = serializeQr(updated);
    emitQrUpdate(req, "QR_ACTIVATED", formatted);

    res
      .status(200)
      .json(new ApiResponse(200, { qrCode: formatted }, "QR code activated."));
  } catch (error) {
    const errCode = (error as { code?: string })?.code;
    if (errCode === "P2034" || errCode === "P2002") {
      return next(
        new ApiError(409, "Concurrent QR activation conflict. Please retry."),
      );
    }
    next(error);
  }
};

export const deactivateQrCode = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { qrId } = req.params;
    assertValidUuid(qrId, "QR ID");

    const confirmNoActiveQr =
      req.body?.confirmNoActiveQr === true ||
      req.body?.confirmNoActiveQr === "true";

    const updated = await prisma.$transaction(async (tx) => {
      const target = await tx.paymentQRCode.findUnique({ where: { id: qrId } });
      if (!target) {
        throw new ApiError(404, "Payment QR code not found.");
      }

      if (target.isActive && !confirmNoActiveQr) {
        throw new ApiError(
          400,
          "Explicit confirmation is required to deactivate the active QR code without selecting a replacement.",
        );
      }

      const qr = await tx.paymentQRCode.update({
        where: { id: qrId },
        data: { isActive: false },
        include: {
          _count: { select: { paymentRequests: true } },
        },
      });

      await tx.paymentAuditLog.create({
        data: {
          action: "QR_DEACTIVATED",
          actorId: req.user!.id,
          actorUserId: req.user!.userId,
          qrCodeId: qr.id,
          details: `Deactivated QR "${qr.label}"`,
        },
      });

      return qr;
    });

    const formatted = serializeQr(updated);
    emitQrUpdate(req, "QR_DEACTIVATED", null);

    res
      .status(200)
      .json(new ApiResponse(200, { qrCode: formatted }, "QR code deactivated."));
  } catch (error) {
    next(error);
  }
};

export const archiveQrCode = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { qrId } = req.params;
    assertValidUuid(qrId, "QR ID");

    const confirmNoActiveQr =
      req.body?.confirmNoActiveQr === true ||
      req.body?.confirmNoActiveQr === "true";

    const rawRemarks =
      typeof req.body?.remarks === "string" ? req.body.remarks.trim() : "";
    const remarks = rawRemarks ? rawRemarks.slice(0, 500) : null;

    const result = await prisma.$transaction(async (tx) => {
      const target = await tx.paymentQRCode.findUnique({ where: { id: qrId } });
      if (!target) {
        throw new ApiError(404, "Payment QR code not found.");
      }

      if (target.isActive && !confirmNoActiveQr) {
        throw new ApiError(
          400,
          "Explicit confirmation is required to archive the active QR code.",
        );
      }

      const qr = await tx.paymentQRCode.update({
        where: { id: qrId },
        data: {
          isActive: false,
          isArchived: true,
          archivedAt: target.archivedAt || new Date(),
        },
        include: {
          _count: { select: { paymentRequests: true } },
        },
      });

      await tx.paymentAuditLog.create({
        data: {
          action: "QR_ARCHIVED",
          actorId: req.user!.id,
          actorUserId: req.user!.userId,
          qrCodeId: qr.id,
          details: `Archived QR "${qr.label}"`,
        },
      });

      return { qr, wasActive: target.isActive };
    });

    const formatted = serializeQr(result.qr);
    if (result.wasActive) {
      emitQrUpdate(req, "QR_ARCHIVED", null);
    }

    res
      .status(200)
      .json(new ApiResponse(200, { qrCode: formatted }, "QR code archived."));
  } catch (error) {
    next(error);
  }
};

export const deleteQrCode = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { qrId } = req.params;
    assertValidUuid(qrId, "QR ID");

    const target = await prisma.paymentQRCode.findUnique({
      where: { id: qrId },
      include: {
        _count: { select: { paymentRequests: true } },
      },
    });

    if (!target) {
      throw new ApiError(404, "Payment QR code not found.");
    }

    if (target.isActive) {
      throw new ApiError(
        409,
        "Cannot delete the active QR code. Activate another QR or deactivate it first.",
      );
    }

    await prisma.$transaction(async (tx) => {
      await tx.paymentAuditLog.create({
        data: {
          action: "QR_DELETED",
          actorId: req.user!.id,
          actorUserId: req.user!.userId,
          details: `Deleted QR "${target.label}" (${target.id})${
            target._count.paymentRequests > 0
              ? ` (unlinked from ${target._count.paymentRequests} historical payment record(s); payment history preserved)`
              : ""
          }`,
        },
      });
      await tx.paymentQRCode.delete({ where: { id: qrId } });
    });

    await getStorageProvider(target.storageProvider)
      .deleteObject(target.storageKey)
      .catch((err) => {
        console.error("Failed to delete QR storage object:", {
          storageKey: target.storageKey,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    res
      .status(200)
      .json(new ApiResponse(200, { id: qrId }, "QR code deleted."));
  } catch (error) {
    next(error);
  }
};

export const updateQrUpiLink = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { qrId } = req.params;
    assertValidUuid(qrId, "QR ID");

    const upiLink = sanitizeUpiLink(req.body?.upiLink);

    const existing = await prisma.paymentQRCode.findUnique({
      where: { id: qrId },
    });
    if (!existing) {
      throw new ApiError(404, "Payment QR code not found.");
    }

    const updated = await prisma.paymentQRCode.update({
      where: { id: qrId },
      data: { upiLink },
      include: { _count: { select: { paymentRequests: true } } },
    });

    await prisma.paymentAuditLog.create({
      data: {
        action: "QR_UPLOADED",
        actorId: req.user.id,
        actorUserId: req.user.userId,
        qrCodeId: updated.id,
        details: upiLink
          ? `Updated UPI link for QR "${updated.label}"`
          : `Cleared UPI link for QR "${updated.label}"`,
      },
    });

    if (updated.isActive && !updated.isArchived) {
      emitQrUpdate(req, "QR_UPDATED", serializeQr(updated, false));
    }

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { qrCode: serializeQr(updated, true) },
          "QR UPI link updated.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

// ======================= ADMIN PAYMENT REQUESTS & HISTORY =======================

export const assignPayment = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const clientId =
      typeof req.body?.clientId === "string" ? req.body.clientId.trim() : "";
    assertValidUuid(clientId, "client ID");

    const normalizedAmount = parseInrAmount(req.body?.amount);

    const client = await prisma.user.findUnique({
      where: { id: clientId },
      select: { id: true, userId: true, displayName: true, role: true, status: true },
    });

    if (!client || client.role !== "CLIENT") {
      throw new ApiError(404, "Client account not found.");
    }
    if (client.status !== "ACTIVE") {
      throw new ApiError(400, "Cannot assign a payment to a suspended client.");
    }

    const rawRemarks =
      typeof req.body?.remarks === "string" ? req.body.remarks.trim() : "";
    const remarks = rawRemarks ? rawRemarks.slice(0, 500) : null;

    const result = await prisma.$transaction(
      async (tx) => {
        const activeQr = await tx.paymentQRCode.findFirst({
          where: { isActive: true, isArchived: false, createdById: req.user!.id },
          select: { id: true },
        });

        const created = await tx.paymentRequest.create({
          data: {
            clientId,
            clientUserIdSnapshot: client.userId,
            clientDisplayNameSnapshot: client.displayName || client.userId,
            amountInr: new Prisma.Decimal(normalizedAmount),
            remarks,
            status: "PENDING",
            qrCodeId: activeQr?.id || null,
            createdById: req.user!.id,
          },
          include: paymentInclude,
        });

        await tx.paymentAuditLog.create({
          data: {
            action: "PAYMENT_ASSIGNED",
            actorId: req.user!.id,
            actorUserId: req.user!.userId,
            targetUserId: clientId,
            paymentRequestId: created.id,
            amountInr: created.amountInr,
            details: `Assigned payment of ₹${created.amountInr.toFixed(2)} to ${client.userId}`,
          },
        });

        return { created };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    const formatted = serializePayment(result.created);
    emitPaymentUpdate(req, clientId, "PAYMENT_ASSIGNED", formatted);

    res.status(201).json(
      new ApiResponse(
        201,
        {
          payment: formatted,
          replacedPaymentId: null,
        },
        "Payment request assigned.",
      ),
    );
  } catch (error) {
    const errCode = (error as { code?: string })?.code;
    if (errCode === "P2034" || errCode === "P2002") {
      return next(
        new ApiError(
          409,
          "Concurrent payment assignment conflict for this client. Please retry.",
        ),
      );
    }
    next(error);
  }
};

export const approvePayment = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { paymentId } = req.params;
    assertValidUuid(paymentId, "payment ID");

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.paymentRequest.findUnique({
        where: { id: paymentId },
      });
      if (!existing) {
        throw new ApiError(404, "Payment request not found.");
      }
      if (existing.status !== "PENDING") {
        throw new ApiError(
          409,
          `Only PENDING payments can be approved (current status: ${existing.status}).`,
        );
      }

      const approverName = req.user!.displayName || req.user!.userId;
      const paid = await tx.paymentRequest.update({
        where: { id: paymentId },
        data: {
          status: "PAID",
          approvedAt: new Date(),
          approvedById: req.user!.id,
          approvedByName: approverName,
        },
        include: paymentInclude,
      });

      await tx.paymentAuditLog.create({
        data: {
          action: "PAYMENT_APPROVED",
          actorId: req.user!.id,
          actorUserId: req.user!.userId,
          targetUserId: paid.clientId,
          paymentRequestId: paid.id,
          amountInr: paid.amountInr,
          details: `Approved payment of ₹${paid.amountInr.toFixed(2)} for ${paid.clientUserIdSnapshot}`,
        },
      });

      return paid;
    });

    const formatted = serializePayment(updated);
    emitPaymentUpdate(req, updated.clientId, "PAYMENT_APPROVED", formatted);

    res
      .status(200)
      .json(new ApiResponse(200, { payment: formatted }, "Payment approved."));
  } catch (error) {
    next(error);
  }
};

export const cancelPayment = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { paymentId } = req.params;
    assertValidUuid(paymentId, "payment ID");

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.paymentRequest.findUnique({
        where: { id: paymentId },
      });
      if (!existing) {
        throw new ApiError(404, "Payment request not found.");
      }
      if (existing.status !== "PENDING") {
        throw new ApiError(
          409,
          `Only PENDING payments can be cancelled (current status: ${existing.status}).`,
        );
      }

      const cancellerName = req.user!.displayName || req.user!.userId;
      const cancelled = await tx.paymentRequest.update({
        where: { id: paymentId },
        data: {
          status: "CANCELLED",
          cancelledAt: new Date(),
          cancelledById: req.user!.id,
          cancelledByName: cancellerName,
        },
        include: paymentInclude,
      });

      await tx.paymentAuditLog.create({
        data: {
          action: "PAYMENT_CANCELLED",
          actorId: req.user!.id,
          actorUserId: req.user!.userId,
          targetUserId: cancelled.clientId,
          paymentRequestId: cancelled.id,
          amountInr: cancelled.amountInr,
          details: `Cancelled payment of ₹${cancelled.amountInr.toFixed(2)} for ${cancelled.clientUserIdSnapshot}`,
        },
      });

      return cancelled;
    });

    const formatted = serializePayment(updated);
    emitPaymentUpdate(req, updated.clientId, "PAYMENT_CANCELLED", formatted);

    res
      .status(200)
      .json(new ApiResponse(200, { payment: formatted }, "Payment cancelled."));
  } catch (error) {
    next(error);
  }
};

export const correctApprovedPayment = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { paymentId } = req.params;
    assertValidUuid(paymentId, "payment ID");

    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (reason.length < 3 || reason.length > 400) {
      throw new ApiError(
        400,
        "A correction reason (3-400 characters) is required.",
      );
    }

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.paymentRequest.findUnique({
        where: { id: paymentId },
      });
      if (!existing) {
        throw new ApiError(404, "Payment request not found.");
      }
      if (existing.status !== "PAID") {
        throw new ApiError(
          409,
          "Only PAID records can undergo erroneous-approval correction.",
        );
      }

      // Preserve original approvedAt & approvedById/Name permanently for audit!
      const actorName = req.user!.displayName || req.user!.userId;
      const corrected = await tx.paymentRequest.update({
        where: { id: paymentId },
        data: {
          status: "CANCELLED",
          cancelledAt: new Date(),
          cancelledById: req.user!.id,
          cancelledByName: actorName,
        },
        include: paymentInclude,
      });

      await tx.paymentAuditLog.create({
        data: {
          action: "PAYMENT_CORRECTED",
          actorId: req.user!.id,
          actorUserId: req.user!.userId,
          targetUserId: corrected.clientId,
          paymentRequestId: corrected.id,
          amountInr: corrected.amountInr,
          details: `Corrected erroneous approval (original approval preserved): ${reason}`.slice(
            0,
            500,
          ),
        },
      });

      return corrected;
    });

    const formatted = serializePayment(updated);
    emitPaymentUpdate(req, updated.clientId, "PAYMENT_CORRECTED", formatted);

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { payment: formatted },
          "Erroneous approval corrected and logged.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const listAdminPayments = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const rawStatus =
      typeof req.query.status === "string"
        ? req.query.status.trim().toUpperCase()
        : "ALL";
    const validStatus =
      rawStatus === "PENDING" ||
      rawStatus === "PAID" ||
      rawStatus === "CANCELLED"
        ? rawStatus
        : undefined;

    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";

    const fromDateRaw =
      typeof req.query.fromDate === "string" ? req.query.fromDate.trim() : "";
    const toDateRaw =
      typeof req.query.toDate === "string" ? req.query.toDate.trim() : "";

    const createdAtFilter: { gte?: Date; lte?: Date } = {};
    if (fromDateRaw) {
      const from = new Date(fromDateRaw);
      if (!Number.isNaN(from.getTime())) {
        createdAtFilter.gte = from;
      }
    }
    if (toDateRaw) {
      const to = new Date(toDateRaw);
      if (!Number.isNaN(to.getTime())) {
        // Include entire end date when passed YYYY-MM-DD
        if (/^\d{4}-\d{2}-\d{2}$/.test(toDateRaw)) {
          to.setUTCHours(23, 59, 59, 999);
        }
        createdAtFilter.lte = to;
      }
    }

    const where: Prisma.PaymentRequestWhereInput = {
      ...(validStatus ? { status: validStatus } : {}),
      ...(Object.keys(createdAtFilter).length > 0
        ? { createdAt: createdAtFilter }
        : {}),
      ...(search
        ? {
            OR: [
              { clientUserIdSnapshot: { contains: search, mode: "insensitive" } },
              {
                clientDisplayNameSnapshot: {
                  contains: search,
                  mode: "insensitive",
                },
              },
              {
                client: {
                  is: {
                    OR: [
                      { userId: { contains: search, mode: "insensitive" } },
                      {
                        displayName: { contains: search, mode: "insensitive" },
                      },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const payments = await prisma.paymentRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }],
      skip,
      take: limit,
      include: paymentInclude,
    });
    const total = await prisma.paymentRequest.count({ where });

    res.status(200).json(
      new ApiResponse(
        200,
        {
          payments: payments.map(serializePayment),
          pagination: {
            page,
            limit,
            total,
            hasMore: skip + payments.length < total,
          },
        },
        "Payment records retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const listPaymentAuditLogs = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const logs = await prisma.paymentAuditLog.findMany({
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    });
    const total = await prisma.paymentAuditLog.count();

    res.status(200).json(
      new ApiResponse(
        200,
        {
          logs: logs.map((l) => ({
            id: l.id,
            action: l.action,
            actorId: l.actorId,
            actorUserId: l.actorUserId,
            targetUserId: l.targetUserId,
            qrCodeId: l.qrCodeId,
            paymentRequestId: l.paymentRequestId,
            amountInr: l.amountInr ? l.amountInr.toFixed(2) : null,
            details: l.details,
            createdAt: l.createdAt,
          })),
          pagination: {
            page,
            limit,
            total,
            hasMore: skip + logs.length < total,
          },
        },
        "Payment audit logs retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

// ======================= CLIENT / AUTHENTICATED ENDPOINTS =======================

export const getActiveQr = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const qrOwnerId =
      req.user?.role === "ADMIN" ? req.user.id : req.user?.adminId ?? undefined;
    const active = await prisma.paymentQRCode.findFirst({
      where: {
        isActive: true,
        isArchived: false,
        ...(qrOwnerId ? { createdById: qrOwnerId } : {}),
      },
    });
    const isAdmin = req.user?.role === "ADMIN";

    res.status(200).json(
      new ApiResponse(
        200,
        { qrCode: active ? serializeQr(active, isAdmin) : null },
        active ? "Active payment QR retrieved." : "No active payment QR set.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const getQrImage = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { qrId } = req.params;
    assertValidUuid(qrId, "QR ID");

    const qr = await prisma.paymentQRCode.findUnique({
      where: { id: qrId },
    });
    if (!qr) {
      throw new ApiError(404, "Payment QR code not found.");
    }

    // Clients may only access the currently active, non-archived QR code
    if (req.user.role !== "ADMIN" && (!qr.isActive || qr.isArchived)) {
      throw new ApiError(403, "Access denied to inactive or archived QR code.");
    }

    const storage = getStorageProvider(qr.storageProvider);
    const stream = await storage.getObjectStream(qr.storageKey);
    const safeName = sanitizeFilename(qr.label);

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", qr.mimeType);
    res.setHeader("Content-Length", String(qr.sizeBytes));
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);

    stream.on("error", (err) => {
      console.error("QR stream error:", err);
      if (!res.headersSent) {
        next(new ApiError(404, "Stored QR image could not be read."));
      } else {
        res.destroy();
      }
    });

    stream.pipe(res);
  } catch (error) {
    next(error);
  }
};

export const getMyPaymentSummary = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const userId = req.user.id;

    const qrOwnerId =
      req.user.role === "ADMIN" ? req.user.id : req.user.adminId ?? undefined;
    const activeQr = await prisma.paymentQRCode.findFirst({
      where: {
        isActive: true,
        isArchived: false,
        ...(qrOwnerId ? { createdById: qrOwnerId } : {}),
      },
    });

    const recentPayments = await prisma.paymentRequest.findMany({
      where: { clientId: userId },
      orderBy: { createdAt: "desc" },
      take: 5,
      include: paymentInclude,
    });

    const pendingAgg = await prisma.paymentRequest.aggregate({
      where: { clientId: userId, status: "PENDING" },
      _sum: { amountInr: true },
    });
    const totalPendingAmount = (
      pendingAgg._sum.amountInr ?? new Prisma.Decimal(0)
    ).toFixed(2);

    const activeRequest =
      recentPayments.find((p) => p.status === "PENDING") ??
      (await prisma.paymentRequest.findFirst({
        where: { clientId: userId, status: "PENDING" },
        orderBy: { createdAt: "desc" },
        include: paymentInclude,
      }));

    const latestRequest = activeRequest || recentPayments[0] || null;

    const isAdmin = req.user.role === "ADMIN";
    res.status(200).json(
      new ApiResponse(
        200,
        {
          activeQr: activeQr ? serializeQr(activeQr, isAdmin) : null,
          activeRequest: activeRequest ? serializePayment(activeRequest) : null,
          latestRequest: latestRequest ? serializePayment(latestRequest) : null,
          recentPayments: recentPayments.map(serializePayment),
          totalPendingAmount,
        },
        "Client payment summary retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const getMyPaymentHistory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const userId = req.user.id;

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.PaymentRequestWhereInput = { clientId: userId };

    const qrOwnerId =
      req.user.role === "ADMIN" ? req.user.id : req.user.adminId ?? undefined;
    const [history, total, activeQr, pendingAgg] = await Promise.all([
      prisma.paymentRequest.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        include: paymentInclude,
      }),
      prisma.paymentRequest.count({ where }),
      prisma.paymentQRCode.findFirst({
        where: {
          isActive: true,
          isArchived: false,
          ...(qrOwnerId ? { createdById: qrOwnerId } : {}),
        },
      }),
      prisma.paymentRequest.aggregate({
        where: { clientId: userId, status: "PENDING" },
        _sum: { amountInr: true },
      }),
    ]);

    const totalPendingAmount = (
      pendingAgg._sum.amountInr ?? new Prisma.Decimal(0)
    ).toFixed(2);
    const isAdmin = req.user.role === "ADMIN";

    res.status(200).json(
      new ApiResponse(
        200,
        {
          payments: history.map(serializePayment),
          activeQr: activeQr ? serializeQr(activeQr, isAdmin) : null,
          totalPendingAmount,
          pagination: {
            page,
            limit,
            total,
            hasMore: skip + history.length < total,
          },
        },
        "Client payment history retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};
