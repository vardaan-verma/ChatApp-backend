import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import type { Server as SocketIOServer } from "socket.io";
import { prisma } from "../../database/prisma.js";
import ApiError from "../../utils/ApiError.js";
import { ApiResponse } from "../../utils/ApiResponse.js";
import { ChatEventEnum } from "../../utils/constants.js";
import {
  assertConversationAccess,
  assertValidUuid,
  convRoom,
  userRoom,
} from "../../utils/conversationAuth.js";
import {
  validateUploadedFile,
  type ValidatedFile,
} from "../../utils/fileValidation.js";
import { getStorageProvider } from "../../services/storage/index.js";
import { resolveCustomAvatarUrl } from "../../utils/avatars.js";
import { isAnyOtherUserOnline } from "../../socket/index.js";
import { socketLogger } from "../../utils/socketLogger.js";
import { sendPushToUsers } from "../../services/fcm.js";
import { getUnreadCountForConversation } from "../chat/pgChatController.js";

const attachmentSelect = {
  id: true,
  originalName: true,
  mimeType: true,
  sizeBytes: true,
  storageProvider: true,
  createdAt: true,
};

function formatMessage(m: {
  id: string;
  conversationId: string;
  content: string;
  clientMessageId: string | null;
  replyToId: string | null;
  isEdited: boolean;
  editedAt: Date | null;
  createdAt: Date;
  senderDisplayName: string | null;
  sender: {
    id: string;
    userId: string;
    displayName: string | null;
    avatarId: string | null;
    customAvatarKey: string | null;
    customAvatarVersion: number;
    role: "SUPER_ADMIN" | "ADMIN" | "EMPLOYEE" | "CLIENT";
  } | null;
  reads: Array<{ userId: string; readAt: Date }>;
  attachments: Array<{
    id: string;
    originalName: string;
    mimeType: string;
    sizeBytes: number;
    storageProvider: string;
    createdAt: Date;
  }>;
}) {
  return {
    id: m.id,
    chatId: m.conversationId,
    content: m.content,
    clientMessageId: m.clientMessageId,
    replyToId: m.replyToId,
    isEdited: m.isEdited,
    editedAt: m.editedAt,
    createdAt: m.createdAt,
    sender: m.sender
      ? {
          id: m.sender.id,
          userId: m.sender.userId,
          displayName: m.sender.displayName || m.sender.userId,
          avatarId: m.sender.avatarId,
          avatarUrl: resolveCustomAvatarUrl(m.sender),
          role: m.sender.role,
        }
      : {
          id: null,
          userId: "deleted",
          displayName: m.senderDisplayName || "Deleted User",
          avatarId: null,
          avatarUrl: null,
          role: "CLIENT" as const,
        },
    readBy: m.reads,
    attachments: m.attachments,
  };
}

export const getMessages = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { chatId } = req.params;
    await assertConversationAccess(chatId, req.user);

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const beforeParam =
      typeof req.query.before === "string" ? req.query.before : undefined;
    const beforeDate = beforeParam ? new Date(beforeParam) : undefined;
    const validBefore =
      beforeDate && !Number.isNaN(beforeDate.getTime())
        ? beforeDate
        : undefined;

    const convDeletion = await prisma.conversationDeletion.findUnique({
      where: {
        conversationId_userId: {
          conversationId: chatId,
          userId: req.user.id,
        },
      },
      select: { clearedAt: true },
    });

    const createdAtFilter: { lt?: Date; gt?: Date } = {};
    if (validBefore) createdAtFilter.lt = validBefore;
    if (convDeletion) createdAtFilter.gt = convDeletion.clearedAt;

    const where = {
      conversationId: chatId,
      deletions: { none: { userId: req.user.id } },
      ...(Object.keys(createdAtFilter).length > 0
        ? { createdAt: createdAtFilter }
        : {}),
    };

    const countWhere = {
      conversationId: chatId,
      deletions: { none: { userId: req.user.id } },
      ...(convDeletion ? { createdAt: { gt: convDeletion.clearedAt } } : {}),
    };

    const skip = validBefore ? 0 : (page - 1) * limit;

    const [messages, total] = await Promise.all([
      prisma.message.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        include: {
          sender: {
            select: {
              id: true,
              userId: true,
              displayName: true,
              avatarId: true,
            customAvatarKey: true,
            customAvatarVersion: true,
              role: true,
            },
          },
          reads: {
            select: {
              userId: true,
              readAt: true,
            },
          },
          attachments: {
            select: attachmentSelect,
          },
        },
      }),
      prisma.message.count({ where: countWhere }),
    ]);

    const formatted = messages.map(formatMessage);

    res.status(200).json(
      new ApiResponse(
        200,
        {
          messages: formatted,
          pagination: {
            page,
            limit,
            total,
            hasMore: skip + formatted.length < total,
          },
        },
        "Messages retrieved successfully.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const sendMessage = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const uploadedKeys: string[] = [];
  const storage = getStorageProvider();
  let memberUserIds: string[] = [];

  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { chatId } = req.params;
    const conversation = await assertConversationAccess(chatId, req.user);
    memberUserIds = conversation.members.map((m) => m.userId);

    const files = Array.isArray(req.files)
      ? (req.files as Express.Multer.File[])
      : [];

    const rawContent =
      typeof req.body?.content === "string" ? req.body.content.trim() : "";
    if (!rawContent && files.length === 0) {
      throw new ApiError(
        400,
        "Message must contain text content or at least one attachment.",
      );
    }
    if (rawContent.length > 4000) {
      throw new ApiError(
        400,
        "Message content must be at most 4000 characters.",
      );
    }

    const clientMessageId =
      typeof req.body?.clientMessageId === "string" &&
      req.body.clientMessageId.trim().length > 0
        ? req.body.clientMessageId.trim().slice(0, 64)
        : null;

    const replyToId =
      typeof req.body?.replyToId === "string" && req.body.replyToId.trim()
        ? req.body.replyToId.trim()
        : null;
    if (replyToId) {
      assertValidUuid(replyToId, "replyToId");
    }

    // Validate all files BEFORE storing any bytes
    const validatedFiles: Array<{
      meta: ValidatedFile;
      buffer: Buffer;
      storageKey: string;
    }> = [];

    for (const file of files) {
      const meta = validateUploadedFile(file);
      const storageKey = `conv/${chatId}/${crypto.randomUUID()}`;
      validatedFiles.push({
        meta,
        buffer: file.buffer,
        storageKey,
      });
    }

    // Check idempotency BEFORE uploading bytes if clientMessageId is set
    if (clientMessageId) {
      const existing = await prisma.message.findUnique({
        where: {
          conversationId_senderId_clientMessageId: {
            conversationId: chatId,
            senderId: req.user.id,
            clientMessageId,
          },
        },
        include: {
          sender: {
            select: { id: true, userId: true, displayName: true, avatarId: true, customAvatarKey: true, customAvatarVersion: true, role: true },
          },
          reads: { select: { userId: true, readAt: true } },
          attachments: { select: attachmentSelect },
        },
      });
      if (existing) {
        const delivered = isAnyOtherUserOnline(
          conversation.members.map((m) => m.userId),
          req.user.id,
        );
        res
          .status(200)
          .json(
            new ApiResponse(
              200,
              { ...formatMessage(existing), delivered },
              "Message already persisted.",
            ),
          );
        return;
      }
    }

    // Persist bytes to configured storage provider
    for (const item of validatedFiles) {
      await storage.putObject({
        key: item.storageKey,
        buffer: item.buffer,
        contentType: item.meta.mimeType,
      });
      uploadedKeys.push(item.storageKey);
    }

    const senderDisplayName = req.user.displayName || req.user.userId;

    const created = await prisma.$transaction(async (tx) => {
      const msg = await tx.message.create({
        data: {
          conversationId: chatId,
          senderId: req.user!.id,
          senderDisplayName,
          clientMessageId,
          content: rawContent,
          replyToId,
          ...(validatedFiles.length > 0
            ? {
                attachments: {
                  create: validatedFiles.map((v) => ({
                    conversationId: chatId,
                    uploaderId: req.user!.id,
                    originalName: v.meta.originalName,
                    storageKey: v.storageKey,
                    storageProvider: storage.providerType,
                    mimeType: v.meta.mimeType,
                    sizeBytes: v.meta.sizeBytes,
                    sha256: v.meta.sha256,
                  })),
                },
              }
            : {}),
        },
        include: {
          sender: {
            select: { id: true, userId: true, displayName: true, avatarId: true, customAvatarKey: true, customAvatarVersion: true, role: true },
          },
          reads: { select: { userId: true, readAt: true } },
          attachments: { select: attachmentSelect },
        },
      });

      await tx.conversation.update({
        where: { id: chatId },
        data: {
          lastMessageId: msg.id,
          updatedAt: new Date(),
        },
      });

      // If a participant previously hid this chat ("Delete for me"), un-hide it
      // on new message while keeping clearedAt so pre-deletion history stays hidden.
      await tx.conversationDeletion.updateMany({
        where: { conversationId: chatId, hidden: true },
        data: { hidden: false },
      });

      return msg;
    });

    const delivered = isAnyOtherUserOnline(
      conversation.members.map((m) => m.userId),
      req.user.id,
    );
    const formatted = { ...formatMessage(created), delivered };

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      io.to(convRoom(chatId)).emit(
        ChatEventEnum.MESSAGE_RECEIVED_EVENT,
        formatted,
      );
      for (const member of conversation.members) {
        io.to(userRoom(member.userId)).emit(
          ChatEventEnum.MESSAGE_RECEIVED_EVENT,
          formatted,
        );
      }
    }

    const recipientIds = conversation.members
      .map((m) => m.userId)
      .filter((uid) => uid !== req.user!.id);
    if (recipientIds.length > 0) {
      const preview = rawContent
        ? rawContent.slice(0, 120)
        : validatedFiles.length === 1
          ? `Sent ${validatedFiles[0].meta.originalName}`
          : `Sent ${validatedFiles.length} attachments`;
      void sendPushToUsers(recipientIds, {
        title:
          conversation.type === "GROUP" && conversation.title
            ? `${senderDisplayName} (${conversation.title})`
            : senderDisplayName,
        body: preview,
        data: {
          type: "message",
          chatId,
          messageId: created.id,
        },
      });
    }

    res
      .status(201)
      .json(new ApiResponse(201, formatted, "Message sent."));
  } catch (error) {
    // Handle concurrent duplicate-send race on (conversationId, senderId, clientMessageId)
    const errCode = (error as { code?: string })?.code;
    const reqClientMessageId =
      typeof req.body?.clientMessageId === "string" &&
      req.body.clientMessageId.trim().length > 0
        ? req.body.clientMessageId.trim().slice(0, 64)
        : null;

    if (errCode === "P2002" && reqClientMessageId && req.user) {
      for (const key of uploadedKeys) {
        await storage.deleteObject(key).catch(() => {});
      }
      const existing = await prisma.message.findUnique({
        where: {
          conversationId_senderId_clientMessageId: {
            conversationId: req.params.chatId,
            senderId: req.user.id,
            clientMessageId: reqClientMessageId,
          },
        },
        include: {
          sender: {
            select: { id: true, userId: true, displayName: true, avatarId: true, customAvatarKey: true, customAvatarVersion: true, role: true },
          },
          reads: { select: { userId: true, readAt: true } },
          attachments: { select: attachmentSelect },
        },
      });
      if (existing) {
        const delivered = isAnyOtherUserOnline(memberUserIds, req.user.id);
        res
          .status(200)
          .json(
            new ApiResponse(
              200,
              { ...formatMessage(existing), delivered },
              "Message already persisted.",
            ),
          );
        return;
      }
    }

    socketLogger.error("message_send_failed", {
      chatId: req.params.chatId,
      userId: req.user?.id,
      error: error instanceof Error ? error.message : String(error),
    });

    // Roll back any uploaded objects if DB persistence fails (no orphaned files)
    for (const key of uploadedKeys) {
      await storage.deleteObject(key).catch(() => {});
    }
    next(error);
  }
};

export const markMessagesAsRead = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { chatId } = req.params;
    await assertConversationAccess(chatId, req.user);

    const requestedIds: string[] = Array.isArray(req.body?.messageIds)
      ? req.body.messageIds.filter(
          (id: unknown): id is string => typeof id === "string",
        )
      : [];

    for (const id of requestedIds) {
      assertValidUuid(id, "message ID");
    }

    const convDeletion = await prisma.conversationDeletion.findUnique({
      where: {
        conversationId_userId: {
          conversationId: chatId,
          userId: req.user.id,
        },
      },
      select: { clearedAt: true },
    });

    const unreadMessages = await prisma.message.findMany({
      where: {
        conversationId: chatId,
        OR: [{ senderId: { not: req.user.id } }, { senderId: null }],
        ...(requestedIds.length > 0 ? { id: { in: requestedIds } } : {}),
        reads: { none: { userId: req.user.id } },
        deletions: { none: { userId: req.user.id } },
        ...(convDeletion?.clearedAt
          ? { createdAt: { gt: convDeletion.clearedAt } }
          : {}),
      },
      select: { id: true },
    });

    const readAt = new Date();
    if (unreadMessages.length > 0) {
      await prisma.messageRead.createMany({
        data: unreadMessages.map((m) => ({
          messageId: m.id,
          userId: req.user!.id,
          readAt,
        })),
        skipDuplicates: true,
      });
    }

    const remainingUnreadCount = await getUnreadCountForConversation(
      chatId,
      req.user.id,
      convDeletion?.clearedAt ?? null,
    );

    if (unreadMessages.length > 0) {
      const io = req.app.get("io") as SocketIOServer | undefined;
      if (io) {
        const readPayload = {
          chatId,
          userId: req.user.id,
          messageIds: unreadMessages.map((m) => m.id),
          readAt,
          unreadCount: remainingUnreadCount,
        };
        io.to(convRoom(chatId)).emit(ChatEventEnum.MESSAGE_READ_EVENT, readPayload);
        io.to(userRoom(req.user.id)).emit(
          ChatEventEnum.MESSAGE_READ_EVENT,
          readPayload,
        );
      }
    }

    res.status(200).json(
      new ApiResponse(
        200,
        {
          chatId,
          readCount: unreadMessages.length,
          unreadCount: remainingUnreadCount,
          messageIds: unreadMessages.map((m) => m.id),
          readAt,
        },
        "Messages marked as read.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const deleteMessageForMe = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { chatId, messageId } = req.params;
    assertValidUuid(messageId, "message ID");
    await assertConversationAccess(chatId, req.user);

    const msg = await prisma.message.findUnique({
      where: { id: messageId },
      select: { id: true, conversationId: true },
    });

    if (!msg || msg.conversationId !== chatId) {
      throw new ApiError(404, "Message not found.");
    }

    await prisma.messageDeletion.upsert({
      where: {
        messageId_userId: {
          messageId,
          userId: req.user.id,
        },
      },
      update: { deletedAt: new Date() },
      create: {
        messageId,
        userId: req.user.id,
      },
    });

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { chatId, messageId },
          "Message deleted for current user.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const deleteMessage = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { chatId, messageId } = req.params;
    assertValidUuid(messageId, "message ID");
    const conversation = await assertConversationAccess(chatId, req.user);

    const msg = await prisma.message.findUnique({
      where: { id: messageId },
      include: {
        attachments: { select: { storageKey: true, storageProvider: true } },
      },
    });

    if (!msg || msg.conversationId !== chatId) {
      throw new ApiError(404, "Message not found.");
    }

    if (req.user.role !== "ADMIN" && msg.senderId !== req.user.id) {
      throw new ApiError(
        403,
        "You can only delete your own messages.",
      );
    }

    await prisma.$transaction(async (tx) => {
      await tx.message.delete({ where: { id: messageId } });
      const latest = await tx.message.findFirst({
        where: { conversationId: chatId },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      await tx.conversation.update({
        where: { id: chatId },
        data: { lastMessageId: latest?.id || null },
      });
    });

    // Delete physical files only AFTER database commit and only if unreferenced
    for (const att of msg.attachments) {
      const refCount = await prisma.attachment.count({
        where: { storageKey: att.storageKey },
      });
      if (refCount === 0) {
        await getStorageProvider(att.storageProvider)
          .deleteObject(att.storageKey)
          .catch((err) => {
            console.error("Failed to delete storage object on message delete:", {
              storageKey: att.storageKey,
              provider: att.storageProvider,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
    }

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      const payload = { chatId, messageId };
      io.to(convRoom(chatId)).emit(ChatEventEnum.MESSAGE_DELETE_EVENT, payload);
      for (const member of conversation.members) {
        io.to(userRoom(member.userId)).emit(
          ChatEventEnum.MESSAGE_DELETE_EVENT,
          payload,
        );
      }
    }

    res
      .status(200)
      .json(new ApiResponse(200, { chatId, messageId }, "Message deleted."));
  } catch (error) {
    next(error);
  }
};
