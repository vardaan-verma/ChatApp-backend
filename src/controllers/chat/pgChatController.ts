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
  isValidUuid,
  userRoom,
} from "../../utils/conversationAuth.js";
import { getStorageProvider } from "../../services/storage/index.js";
import { sendPushToUsers } from "../../services/fcm.js";
import { resolveCustomAvatarUrl } from "../../utils/avatars.js";

const memberSelect = {
  userId: true,
  role: true,
  joinedAt: true,
  user: {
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
  },
};

export async function getUnreadCountForConversation(
  conversationId: string,
  userId: string,
  clearedAt?: Date | null,
): Promise<number> {
  let effectiveClearedAt = clearedAt;
  if (effectiveClearedAt === undefined) {
    const deletion = await prisma.conversationDeletion.findUnique({
      where: {
        conversationId_userId: {
          conversationId,
          userId,
        },
      },
      select: { clearedAt: true },
    });
    effectiveClearedAt = deletion?.clearedAt ?? null;
  }

  return prisma.message.count({
    where: {
      conversationId,
      OR: [{ senderId: { not: userId } }, { senderId: null }],
      reads: { none: { userId } },
      deletions: { none: { userId } },
      ...(effectiveClearedAt
        ? { createdAt: { gt: effectiveClearedAt } }
        : {}),
    },
  });
}

export const listConversations = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const where =
      req.user.role === "ADMIN"
        ? {
            OR: [
              { createdById: req.user.id },
              { members: { some: { userId: req.user.id } } },
            ],
            deletions: {
              none: { userId: req.user.id, hidden: true },
            },
          }
        : {
            members: { some: { userId: req.user.id } },
            deletions: {
              none: { userId: req.user.id, hidden: true },
            },
          };

    const conversations = await prisma.conversation.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      skip,
      take: limit,
      include: {
        members: { select: memberSelect },
        deletions: {
          where: { userId: req.user.id },
          select: { clearedAt: true },
        },
        messages: {
          where: {
            deletions: { none: { userId: req.user.id } },
          },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: {
            id: true,
            content: true,
            senderId: true,
            senderDisplayName: true,
            createdAt: true,
          },
        },
      },
    });
    const total = await prisma.conversation.count({ where });

    const convIds = conversations.map((c) => c.id);
    const clearedByConv = new Map<string, Date | null>(
      conversations.map((c) => [c.id, c.deletions[0]?.clearedAt ?? null]),
    );

    const unreadRows =
      convIds.length > 0
        ? await prisma.message.findMany({
            where: {
              conversationId: { in: convIds },
              OR: [{ senderId: { not: req.user.id } }, { senderId: null }],
              reads: { none: { userId: req.user.id } },
              deletions: { none: { userId: req.user.id } },
            },
            select: {
              conversationId: true,
              createdAt: true,
            },
          })
        : [];

    const unreadCountByConv = new Map<string, number>();
    for (const row of unreadRows) {
      const clearedAt = clearedByConv.get(row.conversationId);
      if (clearedAt && row.createdAt <= clearedAt) continue;
      unreadCountByConv.set(
        row.conversationId,
        (unreadCountByConv.get(row.conversationId) ?? 0) + 1,
      );
    }

    const formatted = conversations.map((c) => {
      const clearedAt = c.deletions[0]?.clearedAt;
      const latestMsg = c.messages[0];
      const visibleLastMessage =
        latestMsg && (!clearedAt || latestMsg.createdAt > clearedAt)
          ? latestMsg
          : null;

      return {
        id: c.id,
        type: c.type,
        title: c.title,
        description: c.description,
        avatarUrl: c.avatarUrl,
        directClientId: c.directClientId,
        unreadCount: unreadCountByConv.get(c.id) ?? 0,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        lastMessage: visibleLastMessage,
        members: c.members.map((m) => ({
          id: m.user.id,
          userId: m.user.userId,
          displayName: m.user.displayName,
          avatarId: m.user.avatarId,
          avatarUrl: resolveCustomAvatarUrl(m.user),
          userRole: m.user.role,
          status: m.user.status,
          memberRole: m.role,
          joinedAt: m.joinedAt,
        })),
      };
    });

    res.status(200).json(
      new ApiResponse(
        200,
        {
          chats: formatted,
          pagination: {
            page,
            limit,
            total,
            hasMore: skip + formatted.length < total,
          },
        },
        "Conversations retrieved successfully.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const getOrCreateDirectConversation = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");

    let targetClientId: string;
    let adminId: string;

    if (req.user.role === "ADMIN") {
      const requestedClientId =
        typeof req.body?.clientId === "string"
          ? req.body.clientId
          : typeof req.body?.participantId === "string"
            ? req.body.participantId
            : "";
      assertValidUuid(requestedClientId, "client ID");

      const client = await prisma.user.findUnique({
        where: { id: requestedClientId },
        select: { id: true, role: true, status: true, adminId: true },
      });
      if (
        !client ||
        client.role === "ADMIN" ||
        client.role === "SUPER_ADMIN" ||
        client.adminId !== req.user.id
      ) {
        throw new ApiError(404, "User not found.");
      }

      adminId = req.user.id;
      targetClientId = client.id;
    } else {
      // Clients/Employees can ONLY open/create their own private conversation with their assigned ADMIN
      if (
        typeof req.body?.clientId === "string" &&
        req.body.clientId !== req.user.id
      ) {
        throw new ApiError(
          403,
          "Clients cannot initiate conversations with other clients.",
        );
      }
      const admin = req.user.adminId
        ? await prisma.user.findFirst({
            where: { id: req.user.adminId, role: "ADMIN", status: "ACTIVE" },
            select: { id: true },
          })
        : await prisma.user.findFirst({
            where: { role: "ADMIN", status: "ACTIVE" },
            select: { id: true },
          });
      if (!admin) {
        throw new ApiError(503, "No active administrator account available.");
      }
      adminId = admin.id;
      targetClientId = req.user.id;
    }

    let conversation = await prisma.conversation.findUnique({
      where: { directClientId: targetClientId },
      include: { members: { select: memberSelect } },
    });

    let isNew = false;
    if (!conversation) {
      isNew = true;
      conversation = await prisma.$transaction(async (tx) => {
        const created = await tx.conversation.create({
          data: {
            type: "DIRECT",
            directClientId: targetClientId,
            createdById: req.user!.id,
            members: {
              create: [
                { userId: adminId, role: "ADMIN" },
                { userId: targetClientId, role: "MEMBER" },
              ],
            },
          },
          include: { members: { select: memberSelect } },
        });
        return created;
      });
    } else {
      // Un-hide conversation for the requesting user if they previously "Deleted for me"
      // (preserves clearedAt so older messages stay hidden)
      await prisma.conversationDeletion.updateMany({
        where: {
          conversationId: conversation.id,
          userId: req.user.id,
          hidden: true,
        },
        data: { hidden: false },
      });
    }

    const unreadCount = isNew
      ? 0
      : await getUnreadCountForConversation(conversation.id, req.user.id);

    const formatted = {
      id: conversation.id,
      type: conversation.type,
      title: conversation.title,
      description: conversation.description,
      directClientId: conversation.directClientId,
      unreadCount,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      members: conversation.members.map((m) => ({
        id: m.user.id,
        userId: m.user.userId,
        displayName: m.user.displayName,
        avatarId: m.user.avatarId,
        userRole: m.user.role,
        status: m.user.status,
        memberRole: m.role,
        joinedAt: m.joinedAt,
      })),
    };

    if (isNew) {
      const io = req.app.get("io") as SocketIOServer | undefined;
      if (io) {
        io.to(userRoom(adminId))
          .to(userRoom(targetClientId))
          .emit(ChatEventEnum.NEW_CHAT_EVENT, formatted);
      }
    }

    res
      .status(isNew ? 201 : 200)
      .json(
        new ApiResponse(
          isNew ? 201 : 200,
          formatted,
          isNew
            ? "Direct conversation created."
            : "Direct conversation retrieved.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const getConversationById = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { chatId } = req.params;
    await assertConversationAccess(chatId, req.user);

    const conversation = await prisma.conversation.findUnique({
      where: { id: chatId },
      include: { members: { select: memberSelect } },
    });
    if (!conversation) {
      throw new ApiError(404, "Conversation not found.");
    }

    const unreadCount = await getUnreadCountForConversation(chatId, req.user.id);

    res.status(200).json(
      new ApiResponse(
        200,
        {
          id: conversation.id,
          type: conversation.type,
          title: conversation.title,
          description: conversation.description,
          directClientId: conversation.directClientId,
          unreadCount,
          createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt,
          members: conversation.members.map((m) => ({
            id: m.user.id,
            userId: m.user.userId,
            displayName: m.user.displayName,
            avatarId: m.user.avatarId,
          avatarUrl: resolveCustomAvatarUrl(m.user),
            userRole: m.user.role,
            status: m.user.status,
            memberRole: m.role,
            joinedAt: m.joinedAt,
          })),
        },
        "Conversation retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const createGroupConversation = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    if (req.user.role !== "ADMIN") {
      throw new ApiError(403, "Only the administrator can create groups.");
    }

    const title =
      typeof req.body?.title === "string"
        ? req.body.title.trim()
        : typeof req.body?.name === "string"
          ? req.body.name.trim()
          : "";
    const description =
      typeof req.body?.description === "string"
        ? req.body.description.trim()
        : null;
    const rawMemberIds: unknown[] = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds
      : [];

    if (!title || title.length > 120) {
      throw new ApiError(
        400,
        "Group name is required and must be at most 120 characters.",
      );
    }

    const uniqueClientIds = Array.from(
      new Set(
        rawMemberIds.filter(
          (id): id is string =>
            typeof id === "string" && isValidUuid(id) && id !== req.user!.id,
        ),
      ),
    );

    if (uniqueClientIds.length === 0) {
      throw new ApiError(
        400,
        "At least one valid client member must be selected.",
      );
    }

    const validClients = await prisma.user.findMany({
      where: {
        id: { in: uniqueClientIds },
        role: { in: ["CLIENT", "EMPLOYEE"] },
        adminId: req.user.id,
        status: "ACTIVE",
      },
      select: { id: true },
    });

    if (validClients.length !== uniqueClientIds.length) {
      throw new ApiError(
        400,
        "One or more selected members are invalid or suspended.",
      );
    }

    const group = await prisma.$transaction(async (tx) => {
      return tx.conversation.create({
        data: {
          type: "GROUP",
          title,
          description,
          createdById: req.user!.id,
          members: {
            create: [
              { userId: req.user!.id, role: "ADMIN" },
              ...uniqueClientIds.map((uid) => ({
                userId: uid,
                role: "MEMBER" as const,
              })),
            ],
          },
        },
        include: { members: { select: memberSelect } },
      });
    });

    const formatted = {
      id: group.id,
      type: group.type,
      title: group.title,
      description: group.description,
      unreadCount: 0,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
      members: group.members.map((m) => ({
        id: m.user.id,
        userId: m.user.userId,
        displayName: m.user.displayName,
        avatarId: m.user.avatarId,
        userRole: m.user.role,
        status: m.user.status,
        memberRole: m.role,
        joinedAt: m.joinedAt,
      })),
    };

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      for (const m of group.members) {
        io.to(userRoom(m.userId)).emit(ChatEventEnum.NEW_CHAT_EVENT, formatted);
      }
    }

    res
      .status(201)
      .json(new ApiResponse(201, formatted, "Group created successfully."));
  } catch (error) {
    next(error);
  }
};

export const updateGroupConversation = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    if (req.user.role !== "ADMIN") {
      throw new ApiError(403, "Only the administrator can update groups.");
    }

    const { chatId } = req.params;
    assertValidUuid(chatId, "group ID");

    const existing = await prisma.conversation.findUnique({
      where: { id: chatId },
    });
    if (!existing || existing.type !== "GROUP") {
      throw new ApiError(404, "Group not found.");
    }

    const title =
      typeof req.body?.title === "string"
        ? req.body.title.trim()
        : typeof req.body?.name === "string"
          ? req.body.name.trim()
          : existing.title;
    const description =
      typeof req.body?.description === "string"
        ? req.body.description.trim()
        : existing.description;

    if (!title || title.length > 120) {
      throw new ApiError(
        400,
        "Group name is required and must be at most 120 characters.",
      );
    }

    const updated = await prisma.conversation.update({
      where: { id: chatId },
      data: { title, description },
      include: { members: { select: memberSelect } },
    });

    const formatted = {
      id: updated.id,
      type: updated.type,
      title: updated.title,
      description: updated.description,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
      members: updated.members.map((m) => ({
        id: m.user.id,
        userId: m.user.userId,
        displayName: m.user.displayName,
        avatarId: m.user.avatarId,
        userRole: m.user.role,
        status: m.user.status,
        memberRole: m.role,
        joinedAt: m.joinedAt,
      })),
    };

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      io.to(convRoom(chatId)).emit(ChatEventEnum.CHAT_UPDATED_EVENT, formatted);
    }

    res
      .status(200)
      .json(new ApiResponse(200, formatted, "Group updated successfully."));
  } catch (error) {
    next(error);
  }
};

export const addGroupMembers = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    if (req.user.role !== "ADMIN") {
      throw new ApiError(403, "Only the administrator can add group members.");
    }

    const { chatId } = req.params;
    assertValidUuid(chatId, "group ID");

    const group = await prisma.conversation.findUnique({
      where: { id: chatId },
      include: { members: { select: { userId: true } } },
    });
    if (!group || group.type !== "GROUP") {
      throw new ApiError(404, "Group not found.");
    }

    const rawMemberIds: unknown[] = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds
      : typeof req.body?.userId === "string"
        ? [req.body.userId]
        : [];

    const existingIds = new Set(group.members.map((m) => m.userId));
    const newIds = Array.from(
      new Set(
        rawMemberIds.filter(
          (id): id is string =>
            typeof id === "string" && isValidUuid(id) && !existingIds.has(id),
        ),
      ),
    );

    if (newIds.length === 0) {
      throw new ApiError(400, "No new valid client IDs provided.");
    }

    const validClients = await prisma.user.findMany({
      where: { id: { in: newIds }, role: { in: ["CLIENT", "EMPLOYEE"] }, adminId: req.user.id, status: "ACTIVE" },
      select: { id: true },
    });
    if (validClients.length !== newIds.length) {
      throw new ApiError(
        400,
        "One or more users are invalid or suspended.",
      );
    }

    await prisma.conversationMember.createMany({
      data: newIds.map((uid) => ({
        conversationId: chatId,
        userId: uid,
        role: "MEMBER" as const,
      })),
      skipDuplicates: true,
    });

    const updated = await prisma.conversation.findUnique({
      where: { id: chatId },
      include: { members: { select: memberSelect } },
    });

    const formatted = updated
      ? {
          id: updated.id,
          type: updated.type,
          title: updated.title,
          description: updated.description,
          avatarUrl: updated.avatarUrl,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
          members: updated.members.map((m) => ({
            id: m.user.id,
            userId: m.user.userId,
            displayName: m.user.displayName,
            avatarId: m.user.avatarId,
          avatarUrl: resolveCustomAvatarUrl(m.user),
            userRole: m.user.role,
            status: m.user.status,
            memberRole: m.role,
            joinedAt: m.joinedAt,
          })),
        }
      : null;

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io && formatted) {
      for (const uid of newIds) {
        io.to(userRoom(uid)).emit(ChatEventEnum.NEW_CHAT_EVENT, formatted);
      }
      io.to(convRoom(chatId)).emit(ChatEventEnum.CHAT_UPDATED_EVENT, formatted);
    }

    res
      .status(200)
      .json(new ApiResponse(200, formatted, "Members added to group."));
  } catch (error) {
    next(error);
  }
};

export const removeGroupMember = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    if (req.user.role !== "ADMIN") {
      throw new ApiError(
        403,
        "Only the administrator can remove group members.",
      );
    }

    const { chatId, userId } = req.params;
    assertValidUuid(chatId, "group ID");
    assertValidUuid(userId, "user ID");

    if (userId === req.user.id) {
      throw new ApiError(400, "Administrator cannot be removed from the group.");
    }

    const group = await prisma.conversation.findUnique({
      where: { id: chatId },
    });
    if (!group || group.type !== "GROUP") {
      throw new ApiError(404, "Group not found.");
    }

    const deleted = await prisma.conversationMember.deleteMany({
      where: { conversationId: chatId, userId },
    });

    if (deleted.count === 0) {
      throw new ApiError(404, "Member not found in this group.");
    }

    // Option A: immediately evict removed member's sockets from the group room
    // and notify them, while preserving all historical messages for admin and remaining members.
    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      io.in(userRoom(userId)).socketsLeave(convRoom(chatId));
      io.to(userRoom(userId)).emit(ChatEventEnum.REMOVED_FROM_CHAT, {
        chatId,
      });
      io.to(convRoom(chatId)).emit(ChatEventEnum.PARTICIPANT_LEFT_EVENT, {
        chatId,
        userId,
      });
    }

    res.status(200).json(
      new ApiResponse(
        200,
        { chatId, removedUserId: userId },
        "Member removed from group (Option A: access immediately revoked).",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const deleteConversationForMe = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    const { chatId } = req.params;
    await assertConversationAccess(chatId, req.user);

    const now = new Date();
    await prisma.conversationDeletion.upsert({
      where: {
        conversationId_userId: {
          conversationId: chatId,
          userId: req.user.id,
        },
      },
      update: {
        clearedAt: now,
        hidden: true,
      },
      create: {
        conversationId: chatId,
        userId: req.user.id,
        clearedAt: now,
        hidden: true,
      },
    });

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { chatId },
          "Conversation hidden for current user.",
        ),
      );
  } catch (error) {
    next(error);
  }
};

export const deleteConversation = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) throw new ApiError(401, "Authentication required.");
    if (req.user.role !== "ADMIN") {
      throw new ApiError(
        403,
        "Only the administrator can delete conversations.",
      );
    }

    const { chatId } = req.params;
    assertValidUuid(chatId, "conversation ID");

    const conversation = await prisma.conversation.findUnique({
      where: { id: chatId },
      include: {
        members: { select: { userId: true } },
        attachments: { select: { storageKey: true, storageProvider: true } },
      },
    });

    if (!conversation) {
      throw new ApiError(404, "Conversation not found.");
    }

    await prisma.conversation.delete({ where: { id: chatId } });

    // Delete physical files only AFTER database commit and only if unreferenced
    for (const att of conversation.attachments) {
      const refCount = await prisma.attachment.count({
        where: { storageKey: att.storageKey },
      });
      if (refCount === 0) {
        await getStorageProvider(att.storageProvider)
          .deleteObject(att.storageKey)
          .catch((err) => {
            console.error("Failed to delete storage object on conversation delete:", {
              storageKey: att.storageKey,
              provider: att.storageProvider,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
    }

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      io.to(convRoom(chatId)).emit(ChatEventEnum.CHAT_DELETED_EVENT, {
        chatId,
      });
      for (const m of conversation.members) {
        io.to(userRoom(m.userId)).emit(ChatEventEnum.CHAT_DELETED_EVENT, {
          chatId,
        });
      }
    }

    res
      .status(200)
      .json(new ApiResponse(200, { chatId }, "Conversation deleted."));
  } catch (error) {
    next(error);
  }
};

export const ringConversation = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }
    const { chatId } = req.params;
    const conversation = await assertConversationAccess(chatId, req.user);

    const memberIds = conversation.members.map((m) => m.userId);
    const activeClients = await prisma.user.findMany({
      where: {
        id: { in: memberIds },
        role: { in: ["CLIENT", "EMPLOYEE"] },
        status: "ACTIVE",
      },
      select: { id: true },
    });
    const activeClientIds = activeClients.map((u) => u.id);

    if (activeClientIds.length === 0) {
      throw new ApiError(400, "No active clients in this conversation to ring.");
    }

    const adminName = req.user.displayName || req.user.userId || "Administrator";
    const title =
      conversation.type === "GROUP" && conversation.title
        ? `InsureTalk Ring (${conversation.title})`
        : "InsureTalk Ring";
    const body = `${adminName} is ringing you.`;

    const io = req.app.get("io") as SocketIOServer | undefined;
    if (io) {
      for (const uid of activeClientIds) {
        io.to(userRoom(uid)).emit(ChatEventEnum.ADMIN_RING_EVENT, {
          type: "ring",
          chatId,
          fromName: adminName,
          title,
          body,
        });
      }
    }

    await sendPushToUsers(activeClientIds, {
      title,
      body,
      channelId: "insuretalk_ringer_v2",
      data: {
        type: "ring",
        chatId,
        fromName: adminName,
        title,
        body,
      },
    });

    res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { chatId, count: activeClientIds.length },
          "Ring alert sent.",
        ),
      );
  } catch (error) {
    next(error);
  }
};
