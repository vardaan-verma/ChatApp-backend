import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import type { Server as SocketIOServer } from "socket.io";
import sharp from "sharp";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { ChatEventEnum } from "../utils/constants.js";
import { resolveCustomAvatarUrl } from "../utils/avatars.js";
import {
  assertValidUuid,
  convRoom,
  userRoom,
} from "../utils/conversationAuth.js";
import { validateUploadedFile } from "../utils/fileValidation.js";
import { getStorageProvider } from "../services/storage/index.js";

const TARGET_AVATAR_SIZE = 512;

async function emitAvatarUpdate(
  req: Request,
  payload: {
    userId: string;
    avatarId: string | null;
    avatarUrl: string | null;
    role: "SUPER_ADMIN" | "ADMIN" | "EMPLOYEE" | "CLIENT";
  },
): Promise<void> {
  const io = req.app.get("io") as SocketIOServer | undefined;
  if (!io) return;

  const eventData = {
    userId: payload.userId,
    avatarId: payload.avatarId,
    avatarUrl: payload.avatarUrl,
  };

  io.to(userRoom(payload.userId)).emit(
    ChatEventEnum.USER_AVATAR_UPDATED_EVENT,
    eventData,
  );

  if (payload.role === "ADMIN") {
    // Admin photo is visible to every active client in chats/headers
    io.emit(ChatEventEnum.USER_AVATAR_UPDATED_EVENT, eventData);
    return;
  }

  io.to("admins").emit(ChatEventEnum.USER_AVATAR_UPDATED_EVENT, eventData);

  const memberships = await prisma.conversationMember.findMany({
    where: { userId: payload.userId },
    select: {
      conversationId: true,
      conversation: {
        select: {
          members: { select: { userId: true } },
        },
      },
    },
  });

  const notifiedUsers = new Set<string>([payload.userId]);
  for (const m of memberships) {
    io.to(convRoom(m.conversationId)).emit(
      ChatEventEnum.USER_AVATAR_UPDATED_EVENT,
      eventData,
    );
    for (const peer of m.conversation.members) {
      if (!notifiedUsers.has(peer.userId)) {
        notifiedUsers.add(peer.userId);
        io.to(userRoom(peer.userId)).emit(
          ChatEventEnum.USER_AVATAR_UPDATED_EVENT,
          eventData,
        );
      }
    }
  }
}

export const uploadMyProfileAvatar = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const storage = getStorageProvider();
  let newStorageKey: string | null = null;

  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    const file = req.file;
    if (!file) {
      throw new ApiError(400, "Profile photo file is required.");
    }

    const validated = validateUploadedFile(file);
    if (!validated.isSafeImage) {
      throw new ApiError(
        400,
        "Only PNG, JPEG, or WebP images are permitted for profile photos.",
      );
    }

    let processedBuffer: Buffer;
    try {
      processedBuffer = await sharp(file.buffer)
        .rotate()
        .resize(TARGET_AVATAR_SIZE, TARGET_AVATAR_SIZE, {
          fit: "cover",
          position: "centre",
        })
        .webp({ quality: 85 })
        .toBuffer();
    } catch {
      throw new ApiError(
        400,
        "Invalid or corrupted image file. Please select a valid image.",
      );
    }

    const currentUser = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        avatarId: true,
        role: true,
        customAvatarKey: true,
        customAvatarProvider: true,
      },
    });

    if (!currentUser) {
      throw new ApiError(404, "User account not found.");
    }

    newStorageKey = `avatars/${currentUser.id}/${crypto.randomUUID()}.webp`;
    await storage.putObject({
      key: newStorageKey,
      buffer: processedBuffer,
      contentType: "image/webp",
    });

    const updated = await prisma.user.update({
      where: { id: currentUser.id },
      data: {
        customAvatarKey: newStorageKey,
        customAvatarProvider: storage.providerType,
        customAvatarVersion: { increment: 1 },
      },
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        customAvatarKey: true,
        customAvatarVersion: true,
        role: true,
        status: true,
      },
    });

    // Clear newStorageKey marker so error cleanup won't delete the committed photo
    const committedKey = newStorageKey;
    newStorageKey = null;

    if (
      currentUser.customAvatarKey &&
      currentUser.customAvatarKey !== committedKey
    ) {
      await getStorageProvider(currentUser.customAvatarProvider || undefined)
        .deleteObject(currentUser.customAvatarKey)
        .catch((err) => {
          console.error("Failed to remove replaced profile avatar object:", {
            key: currentUser.customAvatarKey,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }

    const avatarUrl = resolveCustomAvatarUrl(updated);
    await emitAvatarUpdate(req, {
      userId: updated.id,
      avatarId: updated.avatarId,
      avatarUrl,
      role: updated.role,
    });

    res.status(200).json(
      new ApiResponse(
        200,
        {
          user: {
            id: updated.id,
            userId: updated.userId,
            displayName: updated.displayName,
            avatarId: updated.avatarId,
            avatarUrl,
            role: updated.role,
            status: updated.status,
          },
        },
        "Profile photo updated.",
      ),
    );
  } catch (error) {
    if (newStorageKey) {
      await storage.deleteObject(newStorageKey).catch(() => {});
    }
    next(error);
  }
};

export const deleteMyProfileAvatar = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    const currentUser = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        customAvatarKey: true,
        customAvatarProvider: true,
      },
    });

    if (!currentUser) {
      throw new ApiError(404, "User account not found.");
    }

    const updated = await prisma.user.update({
      where: { id: currentUser.id },
      data: {
        customAvatarKey: null,
        customAvatarProvider: null,
        customAvatarVersion: { increment: 1 },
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

    if (currentUser.customAvatarKey) {
      await getStorageProvider(currentUser.customAvatarProvider || undefined)
        .deleteObject(currentUser.customAvatarKey)
        .catch((err) => {
          console.error("Failed to remove deleted profile avatar object:", {
            key: currentUser.customAvatarKey,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }

    await emitAvatarUpdate(req, {
      userId: updated.id,
      avatarId: updated.avatarId,
      avatarUrl: null,
      role: updated.role,
    });

    res.status(200).json(
      new ApiResponse(
        200,
        {
          user: {
            id: updated.id,
            userId: updated.userId,
            displayName: updated.displayName,
            avatarId: updated.avatarId,
            avatarUrl: null,
            role: updated.role,
            status: updated.status,
          },
        },
        "Reverted to illustrated avatar.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const getUserAvatarImage = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    const { userId } = req.params;
    assertValidUuid(userId, "user ID");

    if (req.user.id !== userId && req.user.role !== "ADMIN") {
      const targetUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { role: true },
      });

      if (!targetUser) {
        throw new ApiError(404, "User not found.");
      }

      if (targetUser.role !== "ADMIN") {
        const sharedConversation = await prisma.conversation.findFirst({
          where: {
            AND: [
              { members: { some: { userId: req.user.id } } },
              { members: { some: { userId } } },
            ],
          },
          select: { id: true },
        });
        if (!sharedConversation) {
          throw new ApiError(403, "Access denied to user profile photo.");
        }
      }
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        customAvatarKey: true,
        customAvatarProvider: true,
      },
    });

    if (!user || !user.customAvatarKey) {
      throw new ApiError(404, "Custom profile photo not found.");
    }

    const storage = getStorageProvider(user.customAvatarProvider || undefined);
    const stream = await storage.getObjectStream(user.customAvatarKey);

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");

    stream.on("error", (err) => {
      console.error("Profile avatar stream error:", err);
      if (!res.headersSent) {
        next(new ApiError(404, "Stored profile photo could not be read."));
      } else {
        res.destroy();
      }
    });

    stream.pipe(res);
  } catch (error) {
    next(error);
  }
};
