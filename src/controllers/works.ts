import type { Request, Response, NextFunction } from "express";
import type { Server as SocketIOServer } from "socket.io";
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { resolveCustomAvatarUrl } from "../utils/avatars.js";
import { ChatEventEnum } from "../utils/constants.js";
import { userRoom } from "../utils/conversationAuth.js";
import { sendPushToUsers } from "../services/fcm.js";
import {
  emitPaymentUpdate,
  paymentInclude,
  serializePayment,
} from "./payment.js";
import { buildWorksExcelBuffer } from "../utils/workExcelExport.js";
import {
  buildWhatsappOtpMessage,
  getAdminWhatsappStatus,
  hashOtpValue,
  normalizeIndianPhone,
  sendAdminWhatsappOtp,
} from "../services/whatsapp/whatsappManager.js";

export const WORK_SERVICES = [
  "Insurance",
  "PUC Certificate",
  "Phone Number Update",
  "Others",
] as const;

const ALLOWED_SERVICE_SET = new Set<string>(WORK_SERVICES);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertValidUuid(id: string, label = "ID"): void {
  if (!UUID_REGEX.test(id)) {
    throw new ApiError(400, `Invalid ${label} format.`);
  }
}

function parseNonNegativeAmount(raw: unknown, label = "Amount"): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(num) || num < 0) {
    throw new ApiError(400, `${label} must be 0 or greater.`);
  }
  const rounded = Math.round(num * 100) / 100;
  if (rounded > 10000000) {
    throw new ApiError(400, `${label} exceeds maximum allowed limit.`);
  }
  return rounded;
}

function parsePositiveAmount(raw: unknown): number {
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(num) || num <= 0) {
    throw new ApiError(400, "Amount must be a positive number.");
  }
  const rounded = Math.round(num * 100) / 100;
  if (rounded > 10000000) {
    throw new ApiError(400, "Amount exceeds maximum allowed limit.");
  }
  return rounded;
}

function parseServices(rawServices: unknown, rawOtherNote: unknown): {
  services: string[];
  otherServiceNote: string | null;
} {
  if (!Array.isArray(rawServices) || rawServices.length === 0) {
    throw new ApiError(400, "Please select at least one service.");
  }
  const cleaned = Array.from(
    new Set(
      rawServices
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter((s) => ALLOWED_SERVICE_SET.has(s)),
    ),
  );
  if (cleaned.length === 0) {
    throw new ApiError(400, "Please select valid services.");
  }

  const hasOthers = cleaned.includes("Others");
  const note =
    typeof rawOtherNote === "string" ? rawOtherNote.trim().slice(0, 255) : "";
  if (hasOthers && !note) {
    throw new ApiError(
      400,
      "Please specify the service details when 'Others' is selected.",
    );
  }

  return {
    services: cleaned,
    otherServiceNote: hasOthers ? note : null,
  };
}

/**
 * Computes UTC Date range for a calendar day in IST (+05:30).
 * Defaults to current IST day if dateStr is omitted.
 */
function getIstDayRange(dateStr?: string): {
  dateKey: string;
  start: Date;
  end: Date;
} {
  const IST_OFFSET_MS = 330 * 60 * 1000;
  let targetYmd: string;
  if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) {
    targetYmd = dateStr.trim();
  } else {
    const nowIst = new Date(Date.now() + IST_OFFSET_MS);
    targetYmd = nowIst.toISOString().slice(0, 10);
  }

  const [y, m, d] = targetYmd.split("-").map(Number);
  const startUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endUtcMs = startUtcMs + 24 * 60 * 60 * 1000;

  return {
    dateKey: targetYmd,
    start: new Date(startUtcMs),
    end: new Date(endUtcMs),
  };
}

const workInclude = {
  employee: {
    select: {
      id: true,
      userId: true,
      displayName: true,
    },
  },
  client: {
    select: {
      id: true,
      userId: true,
      displayName: true,
      avatarId: true,
      customAvatarKey: true,
      customAvatarVersion: true,
    },
  },
  paymentRequest: {
    select: {
      id: true,
      status: true,
      amountInr: true,
    },
  },
} satisfies Prisma.WorkLogInclude;

type PopulatedWork = Prisma.WorkLogGetPayload<{ include: typeof workInclude }>;

function serializeWork(w: PopulatedWork) {
  return {
    id: w.id,
    batchId: w.batchId,
    mode: w.mode,
    status: w.status,
    employeeId: w.employeeId,
    employeeUserId: w.employee.userId,
    employeeName: w.employee.displayName || w.employee.userId,
    clientId: w.clientId,
    clientUserId: w.client?.userId ?? null,
    clientName: w.client ? w.client.displayName || w.client.userId : null,
    clientAvatarId: w.client?.avatarId ?? null,
    clientAvatarUrl: w.client
      ? resolveCustomAvatarUrl({
          id: w.client.id,
          customAvatarKey: w.client.customAvatarKey,
          customAvatarVersion: w.client.customAvatarVersion,
        })
      : null,
    customerName: w.customerName,
    vehicleNumber: w.vehicleNumber,
    customerContact: w.customerContact,
    services: w.services,
    otherServiceNote: w.otherServiceNote,
    amountInr: Number(w.amountInr.toString()),
    upiAmountInr: Number(w.upiAmountInr.toString()),
    cashAmountInr: Number(w.cashAmountInr.toString()),
    isPaid: w.isPaid,
    paidAt: w.paidAt ? w.paidAt.toISOString() : null,
    otpPhone: w.otpPhone ?? null,
    otpVerified: w.otpVerified,
    otpBypassReason: w.otpBypassReason ?? null,
    otpVerifiedAt: w.otpVerifiedAt ? w.otpVerifiedAt.toISOString() : null,
    paymentRequestId: w.paymentRequestId,
    paymentStatus: w.paymentRequest?.status ?? null,
    completedAt: w.completedAt ? w.completedAt.toISOString() : null,
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
  };
}

async function notifyWorksCompleted(
  req: Request,
  works: ReturnType<typeof serializeWork>[],
): Promise<void> {
  if (works.length === 0) return;
  const first = works[0];
  const totalAmt = works.reduce((s, w) => s + w.amountInr, 0);

  const io = req.app.get("io") as SocketIOServer | undefined;
  if (io) {
    for (const w of works) {
      io.to("admins").emit(ChatEventEnum.WORK_UPDATED_EVENT, {
        eventType: "WORK_COMPLETED",
        work: w,
      });
      if (w.clientId) {
        io.to(userRoom(w.clientId)).emit(ChatEventEnum.WORK_UPDATED_EVENT, {
          eventType: "WORK_COMPLETED",
          work: w,
        });
      }
    }
  }

  const admins = req.user?.adminId
    ? await prisma.user.findMany({
        where: { id: req.user.adminId, role: "ADMIN", status: "ACTIVE" },
        select: { id: true },
      })
    : await prisma.user.findMany({
        where: { role: "ADMIN", status: "ACTIVE" },
        select: { id: true },
      });
  const adminIds = admins.map((a) => a.id);

  const summary =
    works.length === 1
      ? `${first.customerName} (${first.vehicleNumber}) — ${first.services.join(", ")} • ₹${totalAmt}`
      : `${works.length} services registered by ${first.employeeName} — Total ₹${totalAmt}`;

  if (adminIds.length > 0) {
    const clientPart = first.clientName
      ? ` for ${first.clientName}`
      : " (Offline)";
    void sendPushToUsers(adminIds, {
      title: `Work Done by ${first.employeeName}`,
      body:
        works.length === 1
          ? `${first.customerName} (${first.vehicleNumber})${clientPart} — ${first.services.join(", ")} • ₹${totalAmt}`
          : `${works.length} works${clientPart} — Total ₹${totalAmt}`,
      data: {
        type: "work_completed",
        workId: first.id,
        clientId: first.clientId || "",
      },
    });
  }

  if (first.mode === "ONLINE" && first.clientId) {
    void sendPushToUsers([first.clientId], {
      title: "Work Completed",
      body: summary,
      data: {
        type: "work_completed",
        workId: first.id,
      },
    });
  }
}

export const getWorkServices = async (_req: Request, res: Response) => {
  res
    .status(200)
    .json(
      new ApiResponse(
        200,
        { services: WORK_SERVICES },
        "Work services retrieved.",
      ),
    );
};

export const listClientsForWork = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const tenantAdminId =
      req.user?.role === "ADMIN" ? req.user.id : req.user?.adminId;
    const clients = await prisma.user.findMany({
      where: {
        role: "CLIENT",
        status: "ACTIVE",
        ...(tenantAdminId ? { adminId: tenantAdminId } : {}),
      },
      orderBy: [{ displayName: "asc" }, { userId: "asc" }],
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        customAvatarKey: true,
        customAvatarVersion: true,
      },
    });

    const formatted = clients.map(
      ({ customAvatarKey, customAvatarVersion, ...rest }) => ({
        ...rest,
        avatarUrl: resolveCustomAvatarUrl({
          id: rest.id,
          customAvatarKey,
          customAvatarVersion,
        }),
      }),
    );

    res
      .status(200)
      .json(
        new ApiResponse(200, { clients: formatted }, "Active clients listed."),
      );
  } catch (error) {
    next(error);
  }
};

interface NormalizedItemInput {
  services: string[];
  otherServiceNote: string | null;
  customerName: string;
  vehicleNumber: string;
  customerContact: string;
  amountInr: number;
  upiAmountInr: number;
  cashAmountInr: number;
}

export const registerWork = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const rawMode =
      typeof req.body?.mode === "string"
        ? req.body.mode.trim().toUpperCase()
        : "";
    if (rawMode !== "ONLINE" && rawMode !== "OFFLINE") {
      throw new ApiError(400, "Work mode must be ONLINE or OFFLINE.");
    }

    let clientId: string | null = null;
    if (rawMode === "ONLINE") {
      const rawClientId =
        typeof req.body?.clientId === "string" ? req.body.clientId.trim() : "";
      if (!rawClientId) {
        throw new ApiError(400, "Please select a client for Online work.");
      }
      assertValidUuid(rawClientId, "client ID");
      const client = await prisma.user.findUnique({
        where: { id: rawClientId },
        select: { id: true, role: true, status: true },
      });
      if (!client || client.role !== "CLIENT") {
        throw new ApiError(404, "Selected client was not found.");
      }
      if (client.status !== "ACTIVE") {
        throw new ApiError(400, "Selected client account is suspended.");
      }
      clientId = client.id;
    }

    const markDone = Boolean(req.body?.markDone);

    const rawItems = Array.isArray(req.body?.items) ? req.body.items : null;
    const normalizedItems: NormalizedItemInput[] = [];

    const parseOneItem = (src: Record<string, unknown>, idx?: number) => {
      const prefix = idx !== undefined ? `Service #${idx + 1}: ` : "";
      const customerName =
        typeof src.customerName === "string"
          ? src.customerName.trim().slice(0, 120)
          : "";
      if (!customerName) {
        throw new ApiError(400, `${prefix}Customer name is required.`);
      }

      const vehicleNumber =
        typeof src.vehicleNumber === "string"
          ? src.vehicleNumber.trim().toUpperCase().slice(0, 40)
          : "";
      if (!vehicleNumber) {
        throw new ApiError(
          400,
          `${prefix}Vehicle / registration number is required.`,
        );
      }

      const customerContact =
        typeof src.customerContact === "string"
          ? src.customerContact.trim().slice(0, 32)
          : "";
      if (!customerContact) {
        throw new ApiError(
          400,
          `${prefix}Customer contact detail is required.`,
        );
      }

      const svcList = Array.isArray(src.services)
        ? src.services
        : typeof src.service === "string"
          ? [src.service]
          : [];
      const { services, otherServiceNote } = parseServices(
        svcList,
        src.otherServiceNote,
      );

      let upiAmountInr = 0;
      let cashAmountInr = 0;
      let amountInr = 0;

      if (rawMode === "OFFLINE") {
        const hasSplit =
          src.upiAmountInr !== undefined || src.cashAmountInr !== undefined;
        if (hasSplit) {
          upiAmountInr = parseNonNegativeAmount(
            src.upiAmountInr,
            `${prefix}UPI amount`,
          );
          cashAmountInr = parseNonNegativeAmount(
            src.cashAmountInr,
            `${prefix}Cash amount`,
          );
          amountInr = Math.round((upiAmountInr + cashAmountInr) * 100) / 100;
          if (amountInr <= 0 && src.amountInr !== undefined) {
            amountInr = parsePositiveAmount(src.amountInr);
          }
          if (amountInr <= 0) {
            throw new ApiError(
              400,
              `${prefix}Enter at least a UPI amount or Cash amount.`,
            );
          }
        } else {
          amountInr = parsePositiveAmount(src.amountInr);
        }
      } else {
        amountInr = parsePositiveAmount(src.amountInr);
      }

      normalizedItems.push({
        services,
        otherServiceNote,
        customerName,
        vehicleNumber,
        customerContact,
        amountInr,
        upiAmountInr,
        cashAmountInr,
      });
    };

    if (rawItems && rawItems.length > 0) {
      if (rawItems.length > 20) {
        throw new ApiError(400, "Maximum 20 services per batch.");
      }
      rawItems.forEach((it: unknown, idx: number) => {
        if (!it || typeof it !== "object") {
          throw new ApiError(400, `Invalid item at position ${idx + 1}.`);
        }
        parseOneItem(it as Record<string, unknown>, idx);
      });
    } else {
      parseOneItem((req.body ?? {}) as Record<string, unknown>);
    }

    const batchId =
      normalizedItems.length > 1 ? crypto.randomUUID() : null;
    const now = new Date();

    if (rawMode === "OFFLINE") {
      const otpJobId =
        typeof req.body?.otpJobId === "string" ? req.body.otpJobId.trim() : "";
      const rawOtp =
        typeof req.body?.otp === "string" ? req.body.otp.trim() : "";
      const rawBypassReason =
        typeof req.body?.otpBypassReason === "string"
          ? req.body.otpBypassReason.trim().slice(0, 255)
          : "";
      const optionalPhone =
        typeof req.body?.alternatePhone === "string" &&
        req.body.alternatePhone.trim()
          ? normalizeIndianPhone(req.body.alternatePhone) ||
            req.body.alternatePhone.trim().slice(0, 20)
          : null;

      const adminId = await resolveAdminIdForEmployeeOrAdmin(req.user);

      if (otpJobId) {
        assertValidUuid(otpJobId, "OTP job ID");
        if (!/^[0-9]{4,8}$/.test(rawOtp)) {
          throw new ApiError(400, "Please enter a valid numeric OTP.");
        }
        const job = await prisma.whatsappOtpJob.findUnique({
          where: { id: otpJobId },
        });
        if (!job) {
          throw new ApiError(404, "OTP request not found. Please send OTP again.");
        }
        if (req.user.role !== "ADMIN" && job.employeeId !== req.user.id) {
          throw new ApiError(403, "You can only verify your own OTP requests.");
        }
        if (job.status === "VERIFIED" || job.verifiedAt) {
          throw new ApiError(400, "This OTP has already been used.");
        }
        if (job.expiresAt <= now) {
          throw new ApiError(400, "OTP has expired. Please send a new OTP.");
        }
        if (job.attempts >= 5) {
          throw new ApiError(
            429,
            "Too many wrong OTP attempts. Please send a new OTP.",
          );
        }

        const expectedBuf = Buffer.from(job.otpHash, "hex");
        const incomingBuf = Buffer.from(
          hashOtpValue(job.requestId, rawOtp),
          "hex",
        );
        if (
          expectedBuf.length !== incomingBuf.length ||
          !crypto.timingSafeEqual(expectedBuf, incomingBuf)
        ) {
          const nextAttempts = job.attempts + 1;
          await prisma.whatsappOtpJob.update({
            where: { id: job.id },
            data: { attempts: nextAttempts },
          });
          const left = Math.max(0, 5 - nextAttempts);
          throw new ApiError(
            400,
            `Incorrect OTP. ${left} attempt(s) remaining.`,
          );
        }

        const createdRows = await prisma.$transaction(async (tx) => {
          const rows = [];
          for (const item of normalizedItems) {
            const created = await tx.workLog.create({
              data: {
                batchId,
                mode: "OFFLINE",
                status: "DONE",
                employeeId: req.user!.id,
                clientId: null,
                customerName: item.customerName,
                vehicleNumber: item.vehicleNumber,
                customerContact: item.customerContact,
                services: item.services,
                otherServiceNote: item.otherServiceNote,
                amountInr: new Prisma.Decimal(item.amountInr),
                upiAmountInr: new Prisma.Decimal(item.upiAmountInr),
                cashAmountInr: new Prisma.Decimal(item.cashAmountInr),
                isPaid: true,
                paidAt: now,
                completedAt: now,
                otpPhone: job.phone,
                otpVerified: true,
                otpBypassReason: null,
                otpVerifiedAt: now,
              },
              include: workInclude,
            });
            rows.push(created);
          }

          await tx.whatsappOtpJob.update({
            where: { id: job.id },
            data: {
              status: "VERIFIED",
              verifiedAt: now,
              workIds: rows.map((r) => r.id),
            },
          });

          return rows;
        });

        const serializedList = createdRows.map(serializeWork);
        await notifyWorksCompleted(req, serializedList);

        res.status(201).json(
          new ApiResponse(
            201,
            {
              work: serializedList[0],
              works: serializedList,
            },
            serializedList.length > 1
              ? `${serializedList.length} offline works verified & registered as Done.`
              : "Offline work verified & registered as Done.",
          ),
        );
        return;
      }

      if (rawBypassReason.length < 3) {
        throw new ApiError(
          400,
          "Customer WhatsApp OTP verification (or a bypass reason after attempting OTP) is required before registering offline work.",
        );
      }

      const adminRow = await prisma.user.findUnique({
        where: { id: adminId },
        select: { allowOtpBypass: true },
      });
      if (req.user.role !== "ADMIN" && adminRow && !adminRow.allowOtpBypass) {
        throw new ApiError(
          403,
          "OTP verification is strictly required by your administrator.",
        );
      }

      const createdRows = await prisma.$transaction(
        normalizedItems.map((item) =>
          prisma.workLog.create({
            data: {
              batchId,
              mode: "OFFLINE",
              status: "DONE",
              employeeId: req.user!.id,
              clientId: null,
              customerName: item.customerName,
              vehicleNumber: item.vehicleNumber,
              customerContact: item.customerContact,
              services: item.services,
              otherServiceNote: item.otherServiceNote,
              amountInr: new Prisma.Decimal(item.amountInr),
              upiAmountInr: new Prisma.Decimal(item.upiAmountInr),
              cashAmountInr: new Prisma.Decimal(item.cashAmountInr),
              isPaid: true,
              paidAt: now,
              completedAt: now,
              otpPhone: optionalPhone,
              otpVerified: false,
              otpBypassReason: rawBypassReason,
              otpVerifiedAt: null,
            },
            include: workInclude,
          }),
        ),
      );

      const serializedList = createdRows.map(serializeWork);
      await notifyWorksCompleted(req, serializedList);

      const first = serializedList[0];
      const grandTotal = serializedList.reduce((s, w) => s + w.amountInr, 0);
      void sendPushToUsers([adminId], {
        title: "Offline Work Registered Without OTP",
        body: `${first.employeeName} marked ₹${grandTotal} Done WITHOUT OTP for ${first.customerName} — Reason: ${rawBypassReason}`,
        data: {
          type: "offline_paid_no_otp",
          workId: first.id,
        },
      });

      res.status(201).json(
        new ApiResponse(
          201,
          {
            work: serializedList[0],
            works: serializedList,
          },
          serializedList.length > 1
            ? `${serializedList.length} offline works registered (Without OTP).`
            : "Offline work registered (Without OTP).",
        ),
      );
      return;
    }

    const createdRows = await prisma.$transaction(
      normalizedItems.map((item) => {
        return prisma.workLog.create({
          data: {
            batchId,
            mode: rawMode,
            status: markDone ? "DONE" : "PENDING",
            employeeId: req.user!.id,
            clientId,
            customerName: item.customerName,
            vehicleNumber: item.vehicleNumber,
            customerContact: item.customerContact,
            services: item.services,
            otherServiceNote: item.otherServiceNote,
            amountInr: new Prisma.Decimal(item.amountInr),
            upiAmountInr: new Prisma.Decimal(item.upiAmountInr),
            cashAmountInr: new Prisma.Decimal(item.cashAmountInr),
            isPaid: false,
            paidAt: null,
            completedAt: markDone ? now : null,
          },
          include: workInclude,
        });
      }),
    );

    const serializedList = createdRows.map(serializeWork);
    if (markDone) {
      await notifyWorksCompleted(req, serializedList);
    } else {
      const io = req.app.get("io") as SocketIOServer | undefined;
      for (const w of serializedList) {
        io?.to("admins").emit(ChatEventEnum.WORK_UPDATED_EVENT, {
          eventType: "WORK_CREATED",
          work: w,
        });
      }
    }

    res.status(201).json(
      new ApiResponse(
        201,
        {
          work: serializedList[0],
          works: serializedList,
        },
        serializedList.length > 1
          ? `${serializedList.length} works registered.`
          : "Work registered.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const listMyWorks = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const rawMode =
      typeof req.query?.mode === "string"
        ? req.query.mode.trim().toUpperCase()
        : "";
    const rawStatus =
      typeof req.query?.status === "string"
        ? req.query.status.trim().toUpperCase()
        : "";
    const rawDate =
      typeof req.query?.date === "string" ? req.query.date.trim() : "";

    const where: Prisma.WorkLogWhereInput = {
      ...(req.user.role === "ADMIN"
        ? { employee: { adminId: req.user.id } }
        : { employeeId: req.user.id }),
      ...(rawMode === "ONLINE" || rawMode === "OFFLINE"
        ? { mode: rawMode }
        : {}),
      ...(rawStatus === "PENDING" || rawStatus === "DONE"
        ? { status: rawStatus }
        : {}),
    };

    if (rawDate.toUpperCase() !== "ALL") {
      const { start, end } = getIstDayRange(rawDate || undefined);
      where.createdAt = { gte: start, lt: end };
    }

    const rows = await prisma.workLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: workInclude,
      take: 200,
    });

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { works: rows.map(serializeWork) },
          "Works retrieved.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const listClientWorks = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const rawStatus =
      typeof req.query?.status === "string"
        ? req.query.status.trim().toUpperCase()
        : "";
    const rawDate =
      typeof req.query?.date === "string" ? req.query.date.trim() : "ALL";

    const where: Prisma.WorkLogWhereInput = {
      mode: "ONLINE",
      clientId: req.user.id,
      ...(rawStatus === "PENDING" || rawStatus === "DONE"
        ? { status: rawStatus }
        : {}),
    };

    if (rawDate.toUpperCase() !== "ALL") {
      const { start, end } = getIstDayRange(rawDate || undefined);
      where.createdAt = { gte: start, lt: end };
    }

    const rows = await prisma.workLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: workInclude,
      take: 200,
    });

    res.status(200).json(
      new ApiResponse(
        200,
        { works: rows.map(serializeWork) },
        "Client works retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const markWorkDone = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { id } = req.params;
    assertValidUuid(id, "work ID");

    const existing = await prisma.workLog.findUnique({ where: { id } });
    if (!existing) throw new ApiError(404, "Work entry not found.");

    if (req.user.role !== "ADMIN" && existing.employeeId !== req.user.id) {
      throw new ApiError(403, "You can only update your own work entries.");
    }
    if (existing.status === "DONE") {
      const populated = await prisma.workLog.findUniqueOrThrow({
        where: { id },
        include: workInclude,
      });
      res
        .status(200)
        .json(
          new ApiResponse(
            200,
            { work: serializeWork(populated) },
            "Work already marked as done.",
          ),
        );
      return;
    }

    const updated = await prisma.workLog.update({
      where: { id },
      data: {
        status: "DONE",
        completedAt: new Date(),
      },
      include: workInclude,
    });

    const serialized = serializeWork(updated);
    await notifyWorksCompleted(req, [serialized]);

    res
      .status(200)
      .json(
        new ApiResponse(200, { work: serialized }, "Work marked as done."),
      );
  } catch (error) {
    next(error);
  }
};

export const markOfflineWorkPaid = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { id } = req.params;
    assertValidUuid(id, "work ID");

    const existing = await prisma.workLog.findUnique({ where: { id } });
    if (!existing) throw new ApiError(404, "Work entry not found.");

    if (req.user.role !== "ADMIN" && existing.employeeId !== req.user.id) {
      throw new ApiError(403, "You can only update your own work entries.");
    }
    if (existing.mode !== "OFFLINE") {
      throw new ApiError(
        400,
        "Only offline works can be marked paid by an employee.",
      );
    }

    const hasSplit =
      req.body?.upiAmountInr !== undefined ||
      req.body?.cashAmountInr !== undefined;

    let nextUpi = Number(existing.upiAmountInr.toString());
    let nextCash = Number(existing.cashAmountInr.toString());
    let nextTotal = Number(existing.amountInr.toString());

    if (hasSplit) {
      nextUpi = parseNonNegativeAmount(req.body?.upiAmountInr, "UPI amount");
      nextCash = parseNonNegativeAmount(req.body?.cashAmountInr, "Cash amount");
      nextTotal = Math.round((nextUpi + nextCash) * 100) / 100;
      if (nextTotal <= 0) {
        throw new ApiError(
          400,
          "Enter at least a positive UPI or Cash amount.",
        );
      }
    } else if (req.body?.amountInr !== undefined) {
      nextTotal = parsePositiveAmount(req.body.amountInr);
    }

    const bypassReason =
      typeof req.body?.bypassReason === "string" && req.body.bypassReason.trim()
        ? req.body.bypassReason.trim().slice(0, 255)
        : "No OTP provided";
    if (req.user.role !== "ADMIN") {
      const adminId = await resolveAdminIdForEmployeeOrAdmin(req.user);
      const adminRow = await prisma.user.findUnique({
        where: { id: adminId },
        select: { allowOtpBypass: true },
      });
      if (adminRow && !adminRow.allowOtpBypass) {
        throw new ApiError(
          403,
          "OTP verification is strictly required by your administrator.",
        );
      }
    }

    const updated = await prisma.workLog.update({
      where: { id },
      data: {
        amountInr: new Prisma.Decimal(nextTotal),
        upiAmountInr: new Prisma.Decimal(nextUpi),
        cashAmountInr: new Prisma.Decimal(nextCash),
        isPaid: true,
        paidAt: new Date(),
        otpVerified: false,
        otpBypassReason: bypassReason,
      },
      include: workInclude,
    });

    const serialized = serializeWork(updated);
    const io = req.app.get("io") as SocketIOServer | undefined;
    io?.to("admins").emit(ChatEventEnum.WORK_UPDATED_EVENT, {
      eventType: "OFFLINE_PAID",
      work: serialized,
    });

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { work: serialized },
          "Offline work marked as paid.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const getAdminTodayWorks = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const rawDate =
      typeof req.query?.date === "string" ? req.query.date.trim() : "";
    const employeeIdParam =
      typeof req.query?.employeeId === "string"
        ? req.query.employeeId.trim()
        : "";
    if (employeeIdParam) {
      assertValidUuid(employeeIdParam, "employee ID");
    }

    const isAllDates = rawDate.toUpperCase() === "ALL";
    const { dateKey, start, end } = getIstDayRange(
      isAllDates ? undefined : rawDate || undefined,
    );

    const rows = await prisma.workLog.findMany({
      where: {
        ...(isAllDates ? {} : { createdAt: { gte: start, lt: end } }),
        ...(employeeIdParam ? { employeeId: employeeIdParam } : {}),
      },
      orderBy: { createdAt: "desc" },
      include: workInclude,
      take: 500,
    });

    const serialized = rows.map(serializeWork);

    const clientMap = new Map<
      string,
      {
        clientId: string;
        clientUserId: string;
        clientName: string;
        clientAvatarId: string | null;
        clientAvatarUrl: string | null;
        totalWorksCount: number;
        doneCount: number;
        pendingCount: number;
        unbilledDoneCount: number;
        unbilledTotalAmountInr: number;
        billedTotalAmountInr: number;
        totalAmountInr: number;
        latestAt: string;
        works: ReturnType<typeof serializeWork>[];
      }
    >();

    const empMap = new Map<
      string,
      {
        employeeId: string;
        employeeUserId: string;
        employeeName: string;
        clientIds: Set<string>;
        onlineDoneCount: number;
        onlinePendingCount: number;
        offlineCount: number;
        offlineUpiCount: number;
        offlineUpiTotalInr: number;
        offlineCashTotalInr: number;
        onlineTotalInr: number;
        offlinePaidTotalInr: number;
      }
    >();

    const offlineWorks: ReturnType<typeof serializeWork>[] = [];

    for (const w of serialized) {
      let empEntry = empMap.get(w.employeeId);
      if (!empEntry) {
        empEntry = {
          employeeId: w.employeeId,
          employeeUserId: w.employeeUserId,
          employeeName: w.employeeName,
          clientIds: new Set<string>(),
          onlineDoneCount: 0,
          onlinePendingCount: 0,
          offlineCount: 0,
          offlineUpiCount: 0,
          offlineUpiTotalInr: 0,
          offlineCashTotalInr: 0,
          onlineTotalInr: 0,
          offlinePaidTotalInr: 0,
        };
        empMap.set(w.employeeId, empEntry);
      }

      if (w.mode === "OFFLINE") {
        offlineWorks.push(w);
        empEntry.offlineCount += 1;
        if (w.upiAmountInr > 0) {
          empEntry.offlineUpiCount += 1;
          empEntry.offlineUpiTotalInr += w.upiAmountInr;
        }
        if (w.cashAmountInr > 0) {
          empEntry.offlineCashTotalInr += w.cashAmountInr;
        }
        if (w.isPaid) {
          const splitSum = w.upiAmountInr + w.cashAmountInr;
          empEntry.offlinePaidTotalInr +=
            splitSum > 0 ? splitSum : w.amountInr;
        }
        continue;
      }

      if (w.clientId) {
        empEntry.clientIds.add(w.clientId);
      }
      if (w.status === "DONE") {
        empEntry.onlineDoneCount += 1;
        empEntry.onlineTotalInr += w.amountInr;
      } else {
        empEntry.onlinePendingCount += 1;
      }

      if (!w.clientId) continue;

      let group = clientMap.get(w.clientId);
      if (!group) {
        group = {
          clientId: w.clientId,
          clientUserId: w.clientUserId || "Client",
          clientName: w.clientName || w.clientUserId || "Client",
          clientAvatarId: w.clientAvatarId,
          clientAvatarUrl: w.clientAvatarUrl,
          totalWorksCount: 0,
          doneCount: 0,
          pendingCount: 0,
          unbilledDoneCount: 0,
          unbilledTotalAmountInr: 0,
          billedTotalAmountInr: 0,
          totalAmountInr: 0,
          latestAt: w.createdAt,
          works: [],
        };
        clientMap.set(w.clientId, group);
      }

      group.works.push(w);
      group.totalWorksCount += 1;
      group.totalAmountInr += w.amountInr;
      if (w.status === "DONE") {
        group.doneCount += 1;
        if (w.paymentRequestId) {
          group.billedTotalAmountInr += w.amountInr;
        } else {
          group.unbilledDoneCount += 1;
          group.unbilledTotalAmountInr += w.amountInr;
        }
      } else {
        group.pendingCount += 1;
      }
      if (w.createdAt > group.latestAt) {
        group.latestAt = w.createdAt;
      }
    }

    const onlineByClient = Array.from(clientMap.values()).sort((a, b) => {
      if (b.unbilledTotalAmountInr !== a.unbilledTotalAmountInr) {
        return b.unbilledTotalAmountInr - a.unbilledTotalAmountInr;
      }
      return b.latestAt.localeCompare(a.latestAt);
    });

    const employeeSummary = Array.from(empMap.values()).map(
      ({ clientIds, ...rest }) => ({
        ...rest,
        clientsServedCount: clientIds.size,
      }),
    );

    res.status(200).json(
      new ApiResponse(
        200,
        {
          date: isAllDates ? "ALL" : dateKey,
          onlineByClient,
          offlineWorks,
          employeeSummary,
        },
        "Today's works retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const askPaymentForClientWorks = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const clientId =
      typeof req.body?.clientId === "string" ? req.body.clientId.trim() : "";
    assertValidUuid(clientId, "client ID");

    const requestedWorkIds = Array.isArray(req.body?.workIds)
      ? req.body.workIds
          .filter((id: unknown): id is string => typeof id === "string")
          .map((id: string) => id.trim())
          .filter((id: string) => UUID_REGEX.test(id))
      : [];

    const rawDate =
      typeof req.body?.date === "string" ? req.body.date.trim() : "";
    const dateFilter =
      rawDate && rawDate.toUpperCase() !== "ALL"
        ? getIstDayRange(rawDate)
        : null;

    const customRemarks =
      typeof req.body?.remarks === "string" ? req.body.remarks.trim() : "";

    const client = await prisma.user.findUnique({
      where: { id: clientId },
      select: {
        id: true,
        userId: true,
        displayName: true,
        role: true,
        status: true,
      },
    });
    if (!client || client.role !== "CLIENT") {
      throw new ApiError(404, "Client account not found.");
    }
    if (client.status !== "ACTIVE") {
      throw new ApiError(
        400,
        "Cannot request payment from a suspended client.",
      );
    }

    const result = await prisma.$transaction(
      async (tx) => {
        const unbilledWorks = await tx.workLog.findMany({
          where: {
            clientId,
            mode: "ONLINE",
            status: "DONE",
            paymentRequestId: null,
            ...(requestedWorkIds.length > 0
              ? { id: { in: requestedWorkIds } }
              : {}),
            ...(dateFilter
              ? { createdAt: { gte: dateFilter.start, lt: dateFilter.end } }
              : {}),
          },
          orderBy: { createdAt: "asc" },
        });

        if (unbilledWorks.length === 0) {
          throw new ApiError(
            400,
            "No completed unbilled works found for this client.",
          );
        }

        const totalDecimal = unbilledWorks.reduce(
          (sum, w) => sum.plus(w.amountInr),
          new Prisma.Decimal(0),
        );
        if (totalDecimal.lte(0)) {
          throw new ApiError(400, "Total payment amount must be positive.");
        }

        const summaryText = unbilledWorks
          .map((w) => {
            const svc = w.services
              .map((s) =>
                s === "Others" && w.otherServiceNote
                  ? w.otherServiceNote
                  : s,
              )
              .join("+");
            return `${w.vehicleNumber} (${svc}) ₹${Number(w.amountInr.toString())}`;
          })
          .join(", ");

        const autoRemarks = `${unbilledWorks.length} work${unbilledWorks.length > 1 ? "s" : ""}: ${summaryText}`;
        const remarks = (customRemarks || autoRemarks).slice(0, 500);

        const activeQr = await tx.paymentQRCode.findFirst({
          where: { isActive: true, isArchived: false, createdById: req.user!.id },
          select: { id: true },
        });

        const created = await tx.paymentRequest.create({
          data: {
            clientId,
            clientUserIdSnapshot: client.userId,
            clientDisplayNameSnapshot: client.displayName || client.userId,
            amountInr: totalDecimal,
            remarks,
            status: "PENDING",
            qrCodeId: activeQr?.id || null,
            createdById: req.user!.id,
          },
          include: paymentInclude,
        });

        await tx.workLog.updateMany({
          where: { id: { in: unbilledWorks.map((w) => w.id) } },
          data: { paymentRequestId: created.id },
        });

        await tx.paymentAuditLog.create({
          data: {
            action: "PAYMENT_ASSIGNED",
            actorId: req.user!.id,
            actorUserId: req.user!.userId,
            targetUserId: clientId,
            paymentRequestId: created.id,
            amountInr: created.amountInr,
            details: `Requested payment of ₹${created.amountInr.toFixed(2)} for ${unbilledWorks.length} work(s) from ${client.userId}`,
          },
        });

        return { created, billedCount: unbilledWorks.length };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    const formatted = serializePayment(result.created);
    emitPaymentUpdate(req, clientId, "PAYMENT_ASSIGNED", formatted);

    const io = req.app.get("io") as SocketIOServer | undefined;
    io?.to("admins").emit(ChatEventEnum.WORK_UPDATED_EVENT, {
      eventType: "PAYMENT_REQUESTED",
      clientId,
      paymentRequestId: formatted.id,
    });

    res.status(201).json(
      new ApiResponse(
        201,
        {
          payment: formatted,
          billedWorksCount: result.billedCount,
        },
        "Payment request sent to client.",
      ),
    );
  } catch (error) {
    const errCode = (error as { code?: string })?.code;
    if (errCode === "P2034") {
      return next(
        new ApiError(
          409,
          "Concurrent billing conflict. Please try again.",
        ),
      );
    }
    next(error);
  }
};

export const exportAdminWorksExcel = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const rawStart =
      typeof req.query?.startDate === "string"
        ? req.query.startDate.trim()
        : "";
    const rawEnd =
      typeof req.query?.endDate === "string" ? req.query.endDate.trim() : "";
    const rawMode =
      typeof req.query?.mode === "string"
        ? req.query.mode.trim().toUpperCase()
        : "";
    const allDates =
      req.query?.all === "1" ||
      req.query?.all === "true" ||
      (!rawStart && !rawEnd);

    let createdAtFilter: { gte?: Date; lt?: Date } | undefined;
    let fileSuffix = "all-dates";
    if (!allDates) {
      const startRange = getIstDayRange(rawStart || rawEnd);
      const endRange = getIstDayRange(rawEnd || rawStart);
      const gte =
        startRange.start <= endRange.start ? startRange.start : endRange.start;
      const lt = startRange.end >= endRange.end ? startRange.end : endRange.end;
      createdAtFilter = { gte, lt };
      fileSuffix =
        startRange.dateKey === endRange.dateKey
          ? startRange.dateKey
          : `${startRange.dateKey}_to_${endRange.dateKey}`;
    }

    const rows = await prisma.workLog.findMany({
      where: {
        status: "DONE",
        employee: { adminId: req.user.id },
        ...(rawMode === "ONLINE" || rawMode === "OFFLINE"
          ? { mode: rawMode }
          : {}),
        ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
      },
      orderBy: [{ createdAt: "desc" }],
      include: {
        employee: {
          select: {
            userId: true,
            displayName: true,
            admin: { select: { userId: true, displayName: true } },
          },
        },
        client: { select: { userId: true, displayName: true } },
        paymentRequest: { select: { status: true } },
      },
    });

    const buffer = await buildWorksExcelBuffer(rows);

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="insuretalk-jobs-${fileSuffix}.xlsx"`,
    );
    res.status(200).send(buffer);
  } catch (error) {
    next(error);
  }
};

// ==================== OFFLINE PAYMENT OTP & CONTROLLED BYPASS ====================

function distributeSplitAcrossWorks(
  works: Array<{ id: string; amountInr: Prisma.Decimal }>,
  totalUpi: number,
  totalCash: number,
): Array<{ id: string; amountInr: number; upiAmountInr: number; cashAmountInr: number }> {
  const combinedTotal = Math.round((totalUpi + totalCash) * 100) / 100;
  if (works.length === 1) {
    return [
      {
        id: works[0].id,
        amountInr: combinedTotal,
        upiAmountInr: totalUpi,
        cashAmountInr: totalCash,
      },
    ];
  }

  const existingSum = works.reduce(
    (s, w) => s + Number(w.amountInr.toString()),
    0,
  );
  let remainingUpi = totalUpi;
  let remainingCash = totalCash;

  return works.map((w, idx) => {
    const isLast = idx === works.length - 1;
    const orig = Number(w.amountInr.toString());
    const ratio = existingSum > 0 ? orig / existingSum : 1 / works.length;
    const upi = isLast
      ? Math.max(0, Math.round(remainingUpi * 100) / 100)
      : Math.round(totalUpi * ratio * 100) / 100;
    const cash = isLast
      ? Math.max(0, Math.round(remainingCash * 100) / 100)
      : Math.round(totalCash * ratio * 100) / 100;
    remainingUpi = Math.round((remainingUpi - upi) * 100) / 100;
    remainingCash = Math.round((remainingCash - cash) * 100) / 100;
    return {
      id: w.id,
      amountInr: Math.round((upi + cash) * 100) / 100,
      upiAmountInr: upi,
      cashAmountInr: cash,
    };
  });
}

async function resolveAdminIdForEmployeeOrAdmin(user: {
  id: string;
  role: string;
  adminId?: string | null;
}): Promise<string> {
  if (user.role === "ADMIN") return user.id;
  if (user.adminId) return user.adminId;
  const fallback = await prisma.user.findFirst({
    where: { role: "ADMIN", status: "ACTIVE" },
    select: { id: true },
  });
  if (!fallback) {
    throw new ApiError(503, "No active administrator account found.");
  }
  return fallback.id;
}

export const getOfflinePaymentPolicy = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const adminId = await resolveAdminIdForEmployeeOrAdmin(req.user);

    const [adminRow, whatsappStatus] = await Promise.all([
      prisma.user.findUnique({
        where: { id: adminId },
        select: { allowOtpBypass: true },
      }),
      getAdminWhatsappStatus(adminId),
    ]);

    res.status(200).json(
      new ApiResponse(
        200,
        {
          allowOtpBypass: adminRow?.allowOtpBypass ?? true,
          whatsappConnected: whatsappStatus.connected,
          whatsappStatus: whatsappStatus.status,
          whatsappPhone: whatsappStatus.phoneNumber,
          whatsappDisplayName: whatsappStatus.displayName,
        },
        "Offline payment policy retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const sendOfflinePaymentOtp = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const rawIds: unknown[] = Array.isArray(req.body?.workIds)
      ? req.body.workIds
      : typeof req.body?.workId === "string"
        ? [req.body.workId]
        : [];
    const workIds = Array.from(
      new Set(rawIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)),
    );
    for (const wid of workIds) {
      assertValidUuid(wid, "work ID");
    }

    const phone = normalizeIndianPhone(String(req.body?.alternatePhone ?? ""));
    if (!phone) {
      throw new ApiError(
        400,
        "Please enter a valid 10-digit WhatsApp phone number.",
      );
    }

    let works: Array<{
      id: string;
      employeeId: string;
      mode: string;
      isPaid: boolean;
      amountInr: Prisma.Decimal;
      customerName: string;
      vehicleNumber: string;
      services: string[];
    }> = [];

    if (workIds.length > 0) {
      works = await prisma.workLog.findMany({
        where: { id: { in: workIds } },
        orderBy: { createdAt: "asc" },
      });
      if (works.length !== workIds.length) {
        throw new ApiError(404, "One or more offline work entries not found.");
      }
      for (const w of works) {
        if (req.user.role !== "ADMIN" && w.employeeId !== req.user.id) {
          throw new ApiError(403, "You can only collect payment for your own jobs.");
        }
        if (w.mode !== "OFFLINE") {
          throw new ApiError(400, "OTP payment verification is only for offline jobs.");
        }
        if (w.isPaid) {
          throw new ApiError(400, "One or more selected jobs are already marked paid.");
        }
      }
    }

    const hasSplit =
      req.body?.upiAmountInr !== undefined || req.body?.cashAmountInr !== undefined;
    let totalUpi = 0;
    let totalCash = 0;
    if (hasSplit) {
      totalUpi = parseNonNegativeAmount(req.body?.upiAmountInr, "UPI amount");
      totalCash = parseNonNegativeAmount(req.body?.cashAmountInr, "Cash amount");
      if (totalUpi + totalCash <= 0) {
        throw new ApiError(400, "Enter a positive UPI or Cash amount.");
      }
    } else if (works.length > 0) {
      totalCash = works.reduce((s, w) => s + Number(w.amountInr.toString()), 0);
    }
    const totalAmountInr = Math.round((totalUpi + totalCash) * 100) / 100;
    if (totalAmountInr <= 0) {
      throw new ApiError(400, "Total payment amount must be greater than zero.");
    }

    const adminId = await resolveAdminIdForEmployeeOrAdmin(req.user);
    const adminRow = await prisma.user.findUnique({
      where: { id: adminId },
      select: { allowOtpBypass: true },
    });

    const otp = String(crypto.randomInt(100000, 999999));
    const requestId = crypto.randomBytes(16).toString("hex");
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const customerName =
      works.length > 0
        ? works[0].customerName
        : typeof req.body?.customerName === "string" &&
            req.body.customerName.trim()
          ? req.body.customerName.trim().slice(0, 120)
          : "Customer";

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const priorJobsForPhone = await prisma.whatsappOtpJob.findMany({
      where: {
        adminId,
        phone,
        createdAt: { gte: thirtyDaysAgo },
      },
      select: { customerName: true },
    });
    const currentNameNorm = customerName.trim().toLowerCase();
    const otherCustomerNames = new Set(
      priorJobsForPhone
        .map((j) => j.customerName.trim().toLowerCase())
        .filter((n) => n && n !== currentNameNorm),
    );
    const suspiciousRepeatPhone = otherCustomerNames.size >= 2;

    const vehicleNumbers =
      works.length > 0
        ? Array.from(
            new Set(
              works
                .map((w) => w.vehicleNumber.trim())
                .filter((v) => v.length > 0),
            ),
          )
        : Array.isArray(req.body?.vehicleNumbers)
          ? Array.from(
              new Set(
                (req.body.vehicleNumbers as unknown[])
                  .filter((v): v is string => typeof v === "string")
                  .map((v) => v.trim().toUpperCase())
                  .filter((v) => v.length > 0),
              ),
            )
          : [];
    const servicesSummary =
      works.length > 0
        ? Array.from(new Set(works.flatMap((w) => w.services))).join(", ")
        : typeof req.body?.servicesSummary === "string"
          ? req.body.servicesSummary.trim().slice(0, 200)
          : "";

    const messageText = buildWhatsappOtpMessage({
      customerName,
      totalAmountInr,
      upiAmountInr: totalUpi,
      cashAmountInr: totalCash,
      vehicleNumbers,
      servicesSummary,
      otp,
    });

    let sessionId: string;
    try {
      const sent = await sendAdminWhatsappOtp({
        adminId,
        phone,
        messageText,
      });
      sessionId = sent.sessionId;
    } catch (sendErr) {
      const baseMsg =
        sendErr instanceof Error
          ? sendErr.message
          : "Admin WhatsApp is offline.";
      const hint = adminRow?.allowOtpBypass
        ? `${baseMsg} You can use 'Mark Paid Without OTP'.`
        : baseMsg;
      throw new ApiError(503, hint);
    }

    const job = await prisma.whatsappOtpJob.create({
      data: {
        requestId,
        sessionId,
        adminId,
        employeeId: req.user.id,
        workIds,
        phone,
        customerName,
        amountInr: new Prisma.Decimal(totalAmountInr),
        upiAmountInr: new Prisma.Decimal(totalUpi),
        cashAmountInr: new Prisma.Decimal(totalCash),
        otpHash: hashOtpValue(requestId, otp),
        status: "SENT",
        suspiciousRepeatPhone,
        expiresAt,
      },
    });

    if (suspiciousRepeatPhone) {
      void sendPushToUsers([adminId], {
        title: "Suspicious Repeat WhatsApp Number",
        body: `${req.user.displayName || req.user.userId} sent an OTP to ${phone} for ${customerName} (₹${totalAmountInr}), which was already used for ${otherCustomerNames.size} other customer(s) in the last 30 days.`,
        data: {
          type: "suspicious_repeat_otp_phone",
          jobId: job.id,
        },
      });
    }

    const maskedPhone = `${phone.slice(0, 5)}****${phone.slice(-3)}`;
    res.status(201).json(
      new ApiResponse(
        201,
        {
          jobId: job.id,
          requestId: job.requestId,
          phone,
          maskedPhone,
          customerName,
          totalAmountInr,
          expiresAt: job.expiresAt.toISOString(),
          allowOtpBypass: adminRow?.allowOtpBypass ?? true,
          suspiciousRepeatPhone,
        },
        `WhatsApp OTP sent to ${maskedPhone}.`,
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const getOfflineOtpStatus = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const jobId = req.params.jobId || "";
    assertValidUuid(jobId, "OTP job ID");

    const job = await prisma.whatsappOtpJob.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        employeeId: true,
        adminId: true,
        status: true,
        phone: true,
        suspiciousRepeatPhone: true,
        expiresAt: true,
        verifiedAt: true,
      },
    });
    if (!job) throw new ApiError(404, "OTP request not found.");
    if (
      req.user.role !== "ADMIN" &&
      job.employeeId !== req.user.id &&
      job.adminId !== req.user.id
    ) {
      throw new ApiError(403, "Forbidden.");
    }

    res.status(200).json(new ApiResponse(200, { job }, "OTP status fetched."));
  } catch (error) {
    next(error);
  }
};

export const verifyOfflinePaymentOtp = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const jobId = typeof req.body?.jobId === "string" ? req.body.jobId.trim() : "";
    const rawOtp = typeof req.body?.otp === "string" ? req.body.otp.trim() : "";
    assertValidUuid(jobId, "OTP job ID");

    if (!/^[0-9]{4,8}$/.test(rawOtp)) {
      throw new ApiError(400, "Please enter a valid numeric OTP.");
    }

    const job = await prisma.whatsappOtpJob.findUnique({ where: { id: jobId } });
    if (!job) throw new ApiError(404, "OTP request not found.");

    if (req.user.role !== "ADMIN" && job.employeeId !== req.user.id) {
      throw new ApiError(403, "You can only verify your own OTP requests.");
    }
    if (job.status === "VERIFIED" || job.verifiedAt) {
      throw new ApiError(400, "This OTP has already been verified.");
    }
    if (job.expiresAt <= new Date()) {
      throw new ApiError(400, "OTP has expired. Please send a new OTP.");
    }
    if (job.attempts >= 5) {
      throw new ApiError(429, "Too many wrong OTP attempts. Send a new OTP.");
    }

    const expectedBuf = Buffer.from(job.otpHash, "hex");
    const incomingBuf = Buffer.from(hashOtpValue(job.requestId, rawOtp), "hex");
    if (
      expectedBuf.length !== incomingBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, incomingBuf)
    ) {
      const nextAttempts = job.attempts + 1;
      await prisma.whatsappOtpJob.update({
        where: { id: job.id },
        data: { attempts: nextAttempts },
      });
      const left = Math.max(0, 5 - nextAttempts);
      throw new ApiError(400, `Incorrect OTP. ${left} attempt(s) remaining.`);
    }

    const works = await prisma.workLog.findMany({
      where: { id: { in: job.workIds } },
      orderBy: { createdAt: "asc" },
    });

    const totalUpi =
      req.body?.upiAmountInr !== undefined
        ? parseNonNegativeAmount(req.body.upiAmountInr, "UPI amount")
        : Number(job.upiAmountInr.toString());
    const totalCash =
      req.body?.cashAmountInr !== undefined
        ? parseNonNegativeAmount(req.body.cashAmountInr, "Cash amount")
        : Number(job.cashAmountInr.toString());

    const allocations = distributeSplitAcrossWorks(works, totalUpi, totalCash);
    const now = new Date();

    const updatedWorks = await prisma.$transaction(async (tx) => {
      await tx.whatsappOtpJob.update({
        where: { id: job.id },
        data: {
          status: "VERIFIED",
          verifiedAt: now,
        },
      });

      const results = [];
      for (const alloc of allocations) {
        const u = await tx.workLog.update({
          where: { id: alloc.id },
          data: {
            status: "DONE",
            completedAt: now,
            amountInr: new Prisma.Decimal(alloc.amountInr),
            upiAmountInr: new Prisma.Decimal(alloc.upiAmountInr),
            cashAmountInr: new Prisma.Decimal(alloc.cashAmountInr),
            isPaid: true,
            paidAt: now,
            otpPhone: job.phone,
            otpVerified: true,
            otpBypassReason: null,
            otpVerifiedAt: now,
          },
          include: workInclude,
        });
        results.push(u);
      }
      return results;
    });

    const serializedList = updatedWorks.map(serializeWork);
    const io = req.app.get("io") as SocketIOServer | undefined;
    for (const sw of serializedList) {
      io?.to("admins").emit(ChatEventEnum.WORK_UPDATED_EVENT, {
        eventType: "OFFLINE_PAID",
        work: sw,
      });
    }

    res.status(200).json(
      new ApiResponse(
        200,
        { works: serializedList, work: serializedList[0] },
        "OTP verified and offline payment marked paid.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const markOfflinePaidBypass = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const rawIds: unknown[] = Array.isArray(req.body?.workIds)
      ? req.body.workIds
      : typeof req.body?.workId === "string"
        ? [req.body.workId]
        : [];
    const workIds = Array.from(
      new Set(rawIds.filter((x): x is string => typeof x === "string")),
    );
    if (workIds.length === 0) {
      throw new ApiError(400, "Select at least one offline job.");
    }
    for (const wid of workIds) {
      assertValidUuid(wid, "work ID");
    }

    const bypassReason =
      typeof req.body?.bypassReason === "string"
        ? req.body.bypassReason.trim().slice(0, 255)
        : "";
    if (bypassReason.length < 3) {
      throw new ApiError(
        400,
        "Please provide a short reason for marking paid without OTP (min 3 characters).",
      );
    }

    const adminId = await resolveAdminIdForEmployeeOrAdmin(req.user);
    const adminRow = await prisma.user.findUnique({
      where: { id: adminId },
      select: { allowOtpBypass: true },
    });
    if (req.user.role !== "ADMIN" && adminRow && !adminRow.allowOtpBypass) {
      throw new ApiError(
        403,
        "OTP verification is strictly required by your administrator.",
      );
    }

    const works = await prisma.workLog.findMany({
      where: { id: { in: workIds } },
      orderBy: { createdAt: "asc" },
    });
    if (works.length !== workIds.length) {
      throw new ApiError(404, "One or more offline work entries not found.");
    }
    for (const w of works) {
      if (req.user.role !== "ADMIN" && w.employeeId !== req.user.id) {
        throw new ApiError(403, "You can only update your own jobs.");
      }
      if (w.mode !== "OFFLINE") {
        throw new ApiError(400, "Only offline jobs support offline payment.");
      }
    }

    const hasSplit =
      req.body?.upiAmountInr !== undefined || req.body?.cashAmountInr !== undefined;
    let totalUpi = 0;
    let totalCash = 0;
    if (hasSplit) {
      totalUpi = parseNonNegativeAmount(req.body?.upiAmountInr, "UPI amount");
      totalCash = parseNonNegativeAmount(req.body?.cashAmountInr, "Cash amount");
      if (totalUpi + totalCash <= 0) {
        throw new ApiError(400, "Enter a positive UPI or Cash amount.");
      }
    } else {
      totalCash = works.reduce((s, w) => s + Number(w.amountInr.toString()), 0);
    }

    const optionalPhone =
      typeof req.body?.alternatePhone === "string" &&
      req.body.alternatePhone.trim()
        ? req.body.alternatePhone.trim().slice(0, 20)
        : null;

    const allocations = distributeSplitAcrossWorks(works, totalUpi, totalCash);
    const now = new Date();

    const updatedWorks = await prisma.$transaction(
      allocations.map((alloc) =>
        prisma.workLog.update({
          where: { id: alloc.id },
          data: {
            status: "DONE",
            completedAt: now,
            amountInr: new Prisma.Decimal(alloc.amountInr),
            upiAmountInr: new Prisma.Decimal(alloc.upiAmountInr),
            cashAmountInr: new Prisma.Decimal(alloc.cashAmountInr),
            isPaid: true,
            paidAt: now,
            otpPhone: optionalPhone,
            otpVerified: false,
            otpBypassReason: bypassReason,
            otpVerifiedAt: null,
          },
          include: workInclude,
        }),
      ),
    );

    const serializedList = updatedWorks.map(serializeWork);
    const io = req.app.get("io") as SocketIOServer | undefined;
    for (const sw of serializedList) {
      io?.to("admins").emit(ChatEventEnum.WORK_UPDATED_EVENT, {
        eventType: "OFFLINE_PAID_NO_OTP",
        work: sw,
      });
    }

    const first = serializedList[0];
    const grandTotal = serializedList.reduce((s, w) => s + w.amountInr, 0);
    void sendPushToUsers([adminId], {
      title: "Offline Payment Without OTP",
      body: `${first.employeeName} marked ₹${grandTotal} paid WITHOUT OTP for ${first.customerName} — Reason: ${bypassReason}`,
      data: {
        type: "offline_paid_no_otp",
        workId: first.id,
      },
    });

    res.status(200).json(
      new ApiResponse(
        200,
        { works: serializedList, work: serializedList[0] },
        "Offline payment marked paid (Without OTP).",
      ),
    );
  } catch (error) {
    next(error);
  }
};
