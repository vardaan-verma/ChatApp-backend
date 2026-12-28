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
import { getStorageProvider } from "../services/storage/index.js";
import { sendPushToUsers } from "../services/fcm.js";
import { ChatEventEnum } from "../utils/constants.js";
import { userRoom } from "../utils/conversationAuth.js";
import {
  ALL_AVATAR_IDS,
  isValidAvatarId,
  pickNextClientAvatarId,
  resolveCustomAvatarUrl,
} from "../utils/avatars.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertValidUuid(id: string): void {
  if (!UUID_REGEX.test(id)) {
    throw new ApiError(400, "Invalid user ID format.");
  }
}

export const listClients = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const search =
      typeof req.query?.search === "string" ? req.query.search.trim() : "";
    const roleParam =
      typeof req.query?.role === "string" ? req.query.role.trim().toUpperCase() : "";

    const roleFilter =
      roleParam === "EMPLOYEE"
        ? { role: "EMPLOYEE" as const }
        : roleParam === "ALL"
          ? { role: { in: ["CLIENT" as const, "EMPLOYEE" as const] } }
          : { role: "CLIENT" as const };

    const clients = await prisma.user.findMany({
      where: {
        ...roleFilter,
        ...(req.user?.role === "ADMIN" ? { adminId: req.user.id } : {}),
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

    const formatted = clients.map(({ customAvatarKey, customAvatarVersion, ...rest }) => ({
      ...rest,
      avatarUrl: resolveCustomAvatarUrl({
        id: rest.id,
        customAvatarKey,
        customAvatarVersion,
      }),
    }));

    res
      .status(200)
      .json(new ApiResponse(200, { users: formatted }, "Client accounts listed."));
  } catch (error) {
    next(error);
  }
};

export const createClient = async (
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
        throw new ApiError(409, "A user with this User ID already exists.");
      }
    } else {
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = generateUserIdCandidate();
        const exists = await prisma.user.findUnique({
          where: { userId: candidate },
        });
        if (!exists) {
          userId = candidate;
          break;
        }
      }
      if (!userId) {
        throw new ApiError(500, "Failed to generate a unique User ID.");
      }
    }

    if (suppliedPassword && suppliedPassword.length < 8) {
      throw new ApiError(
        400,
        "Password must be at least 8 characters long.",
      );
    }

    const plainPassword = suppliedPassword || generateRandomPassword(14);
    const passwordHash = await hashPassword(plainPassword);
    const requestedAvatarId =
      typeof req.body?.avatarId === "string" ? req.body.avatarId.trim() : "";

    if (requestedAvatarId && !isValidAvatarId(requestedAvatarId)) {
      throw new ApiError(400, "Invalid avatar ID.");
    }

    const requestedRole =
      typeof req.body?.role === "string" ? req.body.role.trim().toUpperCase() : "CLIENT";
    const targetRole = requestedRole === "EMPLOYEE" ? "EMPLOYEE" : "CLIENT";

    const created = await prisma.$transaction(async (tx) => {
      const assignedAvatarId =
        requestedAvatarId || (await pickNextClientAvatarId(tx));
      return tx.user.create({
        data: {
          userId,
          displayName: rawDisplayName || null,
          avatarId: assignedAvatarId,
          passwordHash,
          role: targetRole,
          status: "ACTIVE",
          adminId: req.user?.role === "ADMIN" ? req.user.id : null,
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
    });

    res.status(201).json(
      new ApiResponse(
        201,
        {
          user: created,
          initialPassword: plainPassword,
        },
        targetRole === "EMPLOYEE" ? "Employee account created." : "Client account created.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const updateClientAvatar = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    assertValidUuid(id);

    const rawAvatarId =
      typeof req.body?.avatarId === "string" ? req.body.avatarId.trim() : "";
    if (!rawAvatarId || !isValidAvatarId(rawAvatarId)) {
      throw new ApiError(
        400,
        `Invalid avatar ID. Allowed values: ${ALL_AVATAR_IDS.join(", ")}`,
      );
    }

    const target = await prisma.user.findUnique({ where: { id } });
    if (
      !target ||
      target.role === "ADMIN" ||
      target.role === "SUPER_ADMIN" ||
      (req.user?.role === "ADMIN" && target.adminId !== req.user.id)
    ) {
      throw new ApiError(404, "User account not found.");
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { avatarId: rawAvatarId },
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        customAvatarKey: true,
        customAvatarVersion: true,
        role: true,
        status: true,
        updatedAt: true,
      },
    });

    const { customAvatarKey, customAvatarVersion, ...safeUser } = updated;

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          {
            user: {
              ...safeUser,
              avatarUrl: resolveCustomAvatarUrl({
                id: safeUser.id,
                customAvatarKey,
                customAvatarVersion,
              }),
            },
          },
          "Client avatar updated.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const suspendClient = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    assertValidUuid(id);

    const target = await prisma.user.findUnique({ where: { id } });
    if (
      !target ||
      target.role === "ADMIN" ||
      target.role === "SUPER_ADMIN" ||
      (req.user?.role === "ADMIN" && target.adminId !== req.user.id)
    ) {
      throw new ApiError(404, "User account not found.");
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { status: "SUSPENDED" },
      select: {
        id: true,
        userId: true,
        displayName: true,
        role: true,
        status: true,
        updatedAt: true,
      },
    });

    await revokeAllUserSessions(id);
    const io = req.app.get("io") as SocketIOServer | undefined;
    disconnectUserSockets(io, id);

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { user: updated },
          "Client account suspended and active sessions revoked.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const reactivateClient = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    assertValidUuid(id);

    const target = await prisma.user.findUnique({ where: { id } });
    if (
      !target ||
      target.role === "ADMIN" ||
      target.role === "SUPER_ADMIN" ||
      (req.user?.role === "ADMIN" && target.adminId !== req.user.id)
    ) {
      throw new ApiError(404, "User account not found.");
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { status: "ACTIVE" },
      select: {
        id: true,
        userId: true,
        displayName: true,
        role: true,
        status: true,
        updatedAt: true,
      },
    });

    res
      .status(200)
      .json(new ApiResponse(200, { user: updated }, "Client account reactivated."));
  } catch (error) {
    next(error);
  }
};

export const resetClientPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    assertValidUuid(id);

    const target = await prisma.user.findUnique({ where: { id } });
    if (
      !target ||
      target.role === "ADMIN" ||
      target.role === "SUPER_ADMIN" ||
      (req.user?.role === "ADMIN" && target.adminId !== req.user.id)
    ) {
      throw new ApiError(404, "User account not found.");
    }

    const suppliedPassword =
      typeof req.body?.password === "string" ? req.body.password : "";
    if (suppliedPassword && suppliedPassword.length < 8) {
      throw new ApiError(
        400,
        "Password must be at least 8 characters long.",
      );
    }

    if (suppliedPassword && suppliedPassword.length < 8) {
      throw new ApiError(
        400,
        "Password must be at least 8 characters long.",
      );
    }

    const plainPassword = suppliedPassword || generateRandomPassword(14);
    const passwordHash = await hashPassword(plainPassword);

    await prisma.user.update({
      where: { id },
      data: { passwordHash },
    });

    await revokeAllUserSessions(id);
    const io = req.app.get("io") as SocketIOServer | undefined;
    disconnectUserSockets(io, id);

    res.status(200).json(
      new ApiResponse(
        200,
        {
          userId: target.userId,
          newPassword: plainPassword,
        },
        "Client password reset and existing sessions revoked.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const deleteClient = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    assertValidUuid(id);

    const target = await prisma.user.findUnique({ where: { id } });
    if (
      !target ||
      target.role === "ADMIN" ||
      target.role === "SUPER_ADMIN" ||
      (req.user?.role === "ADMIN" && target.adminId !== req.user.id)
    ) {
      throw new ApiError(404, "User account not found.");
    }

    const io = req.app.get("io") as SocketIOServer | undefined;
    disconnectUserSockets(io, id);

    // Clean up only the client's private DIRECT conversation & its attachments
    // (shared GROUP messages and attachments are preserved via onDelete: SetNull)
    const directConv = await prisma.conversation.findUnique({
      where: { directClientId: id },
      include: {
        attachments: {
          select: { storageKey: true, storageProvider: true },
        },
      },
    });

    if (directConv) {
      await prisma.$transaction([
        prisma.conversation.delete({ where: { id: directConv.id } }),
        prisma.user.delete({ where: { id } }),
      ]);

      for (const att of directConv.attachments) {
        const refCount = await prisma.attachment.count({
          where: { storageKey: att.storageKey },
        });
        if (refCount === 0) {
          await getStorageProvider(att.storageProvider)
            .deleteObject(att.storageKey)
            .catch((err) => {
              console.error("Failed to delete storage object on user delete:", {
                storageKey: att.storageKey,
                provider: att.storageProvider,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
      }
    } else {
      await prisma.user.delete({ where: { id } });
    }

    if (target.customAvatarKey) {
      await getStorageProvider(target.customAvatarProvider || undefined)
        .deleteObject(target.customAvatarKey)
        .catch((err) => {
          console.error("Failed to delete custom avatar on user delete:", {
            storageKey: target.customAvatarKey,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }

    res
      .status(200)
      .json(new ApiResponse(200, { id }, "Client account deleted."));
  } catch (error) {
    next(error);
  }
};

export const ringClient = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }
    const { id } = req.params;
    assertValidUuid(id);

    const target = await prisma.user.findUnique({
      where: { id },
      select: { id: true, userId: true, displayName: true, role: true, status: true, adminId: true },
    });

    if (
      !target ||
      target.role === "ADMIN" ||
      target.role === "SUPER_ADMIN" ||
      (req.user.role === "ADMIN" && target.adminId !== req.user.id)
    ) {
      throw new ApiError(404, "User account not found.");
    }
    if (target.status !== "ACTIVE") {
      throw new ApiError(400, "Cannot ring a suspended client.");
    }

    const adminName = req.user.displayName || req.user.userId || "Administrator";
    const ringPayload = {
      type: "ring",
      fromName: adminName,
      title: "InsureTalk Ring",
      body: `${adminName} is ringing you.`,
    };

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      io.to(userRoom(target.id)).emit(ChatEventEnum.ADMIN_RING_EVENT, ringPayload);
    }

    await sendPushToUsers([target.id], {
      title: ringPayload.title,
      body: ringPayload.body,
      channelId: "insuretalk_ringer_v2",
      data: {
        type: "ring",
        fromName: adminName,
        title: ringPayload.title,
        body: ringPayload.body,
      },
    });

    res
      .status(200)
      .json(new ApiResponse(200, { id: target.id }, "Ring alert sent."));
  } catch (error) {
    next(error);
  }
};
