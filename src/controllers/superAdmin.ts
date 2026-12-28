import type { Request, Response, NextFunction } from "express";
import type { Server as SocketIOServer } from "socket.io";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import {
  generateRandomPassword,
  generateUserIdCandidate,
  hashPassword,
  isValidUserId,
  normalizeUserId,
} from "../utils/password.js";
import {
  disconnectUserSockets,
  revokeAllUserSessions,
} from "../utils/session.js";
import {
  ADMIN_DEDICATED_AVATAR_ID,
  isValidAvatarId,
  resolveCustomAvatarUrl,
} from "../utils/avatars.js";
import { buildWorksExcelBuffer } from "../utils/workExcelExport.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertValidUuid(id: string): void {
  if (!UUID_REGEX.test(id)) {
    throw new ApiError(400, "Invalid admin ID format.");
  }
}

export const listAdmins = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const search =
      typeof req.query?.search === "string" ? req.query.search.trim() : "";

    const admins = await prisma.user.findMany({
      where: {
        role: "ADMIN",
        ...(search
          ? {
              OR: [
                { userId: { contains: search, mode: "insensitive" } },
                { displayName: { contains: search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        customAvatarKey: true,
        customAvatarVersion: true,
        role: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        lastLoginAt: true,
      },
    });

    const adminIds = admins.map((a) => a.id);
    const counts =
      adminIds.length > 0
        ? await prisma.user.groupBy({
            by: ["adminId", "role"],
            where: {
              adminId: { in: adminIds },
              role: { in: ["CLIENT", "EMPLOYEE"] },
            },
            _count: { _all: true },
          })
        : [];

    const countMap = new Map<string, { clients: number; employees: number }>();
    for (const row of counts) {
      if (!row.adminId) continue;
      const cur = countMap.get(row.adminId) ?? { clients: 0, employees: 0 };
      if (row.role === "CLIENT") cur.clients = row._count._all;
      if (row.role === "EMPLOYEE") cur.employees = row._count._all;
      countMap.set(row.adminId, cur);
    }

    const formatted = admins.map(
      ({ customAvatarKey, customAvatarVersion, ...rest }) => {
        const c = countMap.get(rest.id) ?? { clients: 0, employees: 0 };
        return {
          ...rest,
          avatarUrl: resolveCustomAvatarUrl({
            id: rest.id,
            customAvatarKey,
            customAvatarVersion,
          }),
          clientCount: c.clients,
          employeeCount: c.employees,
        };
      },
    );

    res
      .status(200)
      .json(new ApiResponse(200, { admins: formatted }, "Admins listed."));
  } catch (error) {
    next(error);
  }
};

export const createAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const rawUserId =
      typeof req.body?.userId === "string" ? req.body.userId : "";
    const rawDisplayName =
      typeof req.body?.displayName === "string"
        ? req.body.displayName.trim()
        : "";
    const suppliedPassword =
      typeof req.body?.password === "string" ? req.body.password : "";

    let userId = normalizeUserId(rawUserId);
    if (userId) {
      if (!isValidUserId(userId)) {
        throw new ApiError(
          400,
          "User ID must be 3-32 characters (letters, numbers, hyphens, underscores).",
        );
      }
      const existing = await prisma.user.findUnique({ where: { userId } });
      if (existing) {
        throw new ApiError(409, "That User ID is already in use.");
      }
    } else {
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = generateUserIdCandidate("adm");
        const existing = await prisma.user.findUnique({
          where: { userId: candidate },
        });
        if (!existing) {
          userId = candidate;
          break;
        }
      }
      if (!userId) {
        throw new ApiError(500, "Could not generate unique admin User ID.");
      }
    }

    if (suppliedPassword && suppliedPassword.length < 8) {
      throw new ApiError(400, "Password must be at least 8 characters long.");
    }

    const plainPassword = suppliedPassword || generateRandomPassword(12);
    const passwordHash = await hashPassword(plainPassword);
    const displayName = rawDisplayName || userId;
    const requestedAvatarId =
      typeof req.body?.avatarId === "string" ? req.body.avatarId.trim() : "";

    if (requestedAvatarId && !isValidAvatarId(requestedAvatarId)) {
      throw new ApiError(400, "Invalid avatar ID.");
    }

    const admin = await prisma.user.create({
      data: {
        userId,
        displayName,
        avatarId: requestedAvatarId || ADMIN_DEDICATED_AVATAR_ID,
        passwordHash,
        role: "ADMIN",
        status: "ACTIVE",
      },
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        role: true,
        status: true,
        createdAt: true,
      },
    });

    res.status(201).json(
      new ApiResponse(
        201,
        {
          user: {
            ...admin,
            avatarUrl: null,
            clientCount: 0,
            employeeCount: 0,
          },
          credentials: {
            userId: admin.userId,
            password: plainPassword,
          },
        },
        "Admin account created.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const suspendAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id ?? "";
    assertValidUuid(id);

    const target = await prisma.user.findUnique({
      where: { id },
      select: { id: true, userId: true, role: true, status: true },
    });

    if (!target || target.role !== "ADMIN") {
      throw new ApiError(404, "Admin account not found.");
    }

    // Rotate password hash to an unguessable random password on suspend
    const scrambledHash = await hashPassword(generateRandomPassword(24));

    const updated = await prisma.user.update({
      where: { id: target.id },
      data: {
        status: "SUSPENDED",
        passwordHash: scrambledHash,
      },
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        role: true,
        status: true,
      },
    });

    // Revoke sessions & disconnect sockets for this admin AND all employees/clients under this admin
    const affectedUsers = await prisma.user.findMany({
      where: {
        OR: [{ id: target.id }, { adminId: target.id }],
      },
      select: { id: true },
    });

    const io = req.app.get("io") as SocketIOServer | undefined;
    for (const u of affectedUsers) {
      await revokeAllUserSessions(u.id);
      await disconnectUserSockets(io, u.id);
    }

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { user: updated },
          "Admin and all associated accounts suspended.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const unsuspendAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id ?? "";
    assertValidUuid(id);

    const suppliedPassword =
      typeof req.body?.password === "string" ? req.body.password.trim() : "";

    if (!suppliedPassword || suppliedPassword.length < 8) {
      throw new ApiError(
        400,
        "A new password (at least 8 characters) is required to unsuspend this admin.",
      );
    }

    const target = await prisma.user.findUnique({
      where: { id },
      select: { id: true, userId: true, role: true },
    });

    if (!target || target.role !== "ADMIN") {
      throw new ApiError(404, "Admin account not found.");
    }

    const passwordHash = await hashPassword(suppliedPassword);

    const updated = await prisma.user.update({
      where: { id: target.id },
      data: {
        status: "ACTIVE",
        passwordHash,
      },
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        role: true,
        status: true,
      },
    });

    res.status(200).json(
      new ApiResponse(
        200,
        {
          user: updated,
          credentials: {
            userId: updated.userId,
            password: suppliedPassword,
          },
        },
        "Admin account unsuspended with new password.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const resetAdminPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id ?? "";
    assertValidUuid(id);

    const target = await prisma.user.findUnique({
      where: { id },
      select: { id: true, userId: true, role: true },
    });

    if (!target || target.role !== "ADMIN") {
      throw new ApiError(404, "Admin account not found.");
    }

    const suppliedPassword =
      typeof req.body?.password === "string" ? req.body.password.trim() : "";
    if (suppliedPassword && suppliedPassword.length < 8) {
      throw new ApiError(400, "Password must be at least 8 characters long.");
    }

    const plainPassword = suppliedPassword || generateRandomPassword(12);
    const passwordHash = await hashPassword(plainPassword);

    await prisma.user.update({
      where: { id: target.id },
      data: { passwordHash },
    });

    await revokeAllUserSessions(target.id);
    const io = req.app.get("io") as SocketIOServer | undefined;
    await disconnectUserSockets(io, target.id);

    res.status(200).json(
      new ApiResponse(
        200,
        {
          credentials: {
            userId: target.userId,
            password: plainPassword,
          },
        },
        "Admin password reset successfully.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

function getIstDayRangeForExport(dateStr?: string): {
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

export const exportSuperAdminWorksExcel = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const rawStart =
      typeof req.query?.startDate === "string"
        ? req.query.startDate.trim()
        : "";
    const rawEnd =
      typeof req.query?.endDate === "string" ? req.query.endDate.trim() : "";
    const rawAdminId =
      typeof req.query?.adminId === "string" ? req.query.adminId.trim() : "";
    const rawMode =
      typeof req.query?.mode === "string"
        ? req.query.mode.trim().toUpperCase()
        : "";

    if (rawAdminId) {
      assertValidUuid(rawAdminId);
    }

    const allDates =
      req.query?.all === "1" ||
      req.query?.all === "true" ||
      (!rawStart && !rawEnd);

    let createdAtFilter: { gte?: Date; lt?: Date } | undefined;
    let fileSuffix = "all-dates";
    if (!allDates) {
      const startRange = getIstDayRangeForExport(rawStart || rawEnd);
      const endRange = getIstDayRangeForExport(rawEnd || rawStart);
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
        ...(rawAdminId ? { employee: { adminId: rawAdminId } } : {}),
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
      `attachment; filename="insuretalk-all-jobs-${fileSuffix}.xlsx"`,
    );
    res.status(200).send(buffer);
  } catch (error) {
    next(error);
  }
};
