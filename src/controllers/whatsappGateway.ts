import type { Request, Response } from "express";
import { prisma } from "../database/prisma.js";
import {
  connectAdminWhatsapp,
  disconnectAdminWhatsapp,
  getAdminWhatsappStatus,
} from "../services/whatsapp/whatsappManager.js";

function getAdminId(req: Request, res: Response): string | null {
  const user = req.user;
  if (!user || user.role !== "ADMIN") {
    res.status(403).json({ error: "Admin access required" });
    return null;
  }
  return user.id;
}

export async function getAdminWhatsappGateway(req: Request, res: Response): Promise<void> {
  const adminId = getAdminId(req, res);
  if (!adminId) return;

  try {
    const [adminUser, status, recentOtpJobs] = await Promise.all([
      prisma.user.findUnique({
        where: { id: adminId },
        select: { allowOtpBypass: true },
      }),
      getAdminWhatsappStatus(adminId),
      prisma.whatsappOtpJob.findMany({
        where: { adminId },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: {
          id: true,
          requestId: true,
          phone: true,
          customerName: true,
          amountInr: true,
          upiAmountInr: true,
          cashAmountInr: true,
          status: true,
          suspiciousRepeatPhone: true,
          attempts: true,
          createdAt: true,
          verifiedAt: true,
          expiresAt: true,
        },
      }),
    ]);

    res.json({
      allowOtpBypass: adminUser?.allowOtpBypass ?? true,
      session: status,
      recentOtpJobs: recentOtpJobs.map((j) => ({
        ...j,
        amountInr: Number(j.amountInr),
        upiAmountInr: Number(j.upiAmountInr),
        cashAmountInr: Number(j.cashAmountInr),
      })),
    });
  } catch (err) {
    console.error("getAdminWhatsappGateway error:", err);
    res.status(500).json({ error: "Failed to load WhatsApp OTP gateway status" });
  }
}

export async function connectAdminWhatsappGateway(req: Request, res: Response): Promise<void> {
  const adminId = getAdminId(req, res);
  if (!adminId) return;

  try {
    const status = await connectAdminWhatsapp(adminId);
    res.json({ session: status });
  } catch (err) {
    console.error("connectAdminWhatsappGateway error:", err);
    res.status(500).json({ error: "Failed to start WhatsApp pairing" });
  }
}

export async function disconnectAdminWhatsappGateway(req: Request, res: Response): Promise<void> {
  const adminId = getAdminId(req, res);
  if (!adminId) return;

  try {
    const status = await disconnectAdminWhatsapp(adminId);
    res.json({ session: status });
  } catch (err) {
    console.error("disconnectAdminWhatsappGateway error:", err);
    res.status(500).json({ error: "Failed to disconnect WhatsApp" });
  }
}

export async function updateAdminWhatsappBypassPolicy(
  req: Request,
  res: Response
): Promise<void> {
  const adminId = getAdminId(req, res);
  if (!adminId) return;

  try {
    const { allowOtpBypass } = req.body as { allowOtpBypass?: unknown };
    if (typeof allowOtpBypass !== "boolean") {
      res.status(400).json({ error: "allowOtpBypass boolean is required" });
      return;
    }

    const updated = await prisma.user.update({
      where: { id: adminId },
      data: { allowOtpBypass },
      select: { allowOtpBypass: true },
    });

    res.json({ allowOtpBypass: updated.allowOtpBypass });
  } catch (err) {
    console.error("updateAdminWhatsappBypassPolicy error:", err);
    res.status(500).json({ error: "Failed to update OTP bypass policy" });
  }
}
