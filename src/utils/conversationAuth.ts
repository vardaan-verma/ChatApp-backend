import type { UserRole } from "@prisma/client";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(id: string): boolean {
  return UUID_REGEX.test(id);
}

export function assertValidUuid(id: string, label = "ID"): void {
  if (!isValidUuid(id)) {
    throw new ApiError(400, `Invalid ${label} format.`);
  }
}

export function convRoom(conversationId: string): string {
  return `conv:${conversationId}`;
}

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

/**
 * Verifies that `user` is authorized to access `conversationId`.
 * - ADMIN may access any existing conversation.
 * - CLIENT may access only if an active ConversationMember row exists.
 *   (Option A: removing a client from a group deletes their ConversationMember row,
 *   so access is immediately revoked.)
 */
export async function assertConversationAccess(
  conversationId: string,
  user: { id: string; role: UserRole },
) {
  assertValidUuid(conversationId, "conversation ID");

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: {
      members: {
        select: {
          userId: true,
          role: true,
          joinedAt: true,
        },
      },
    },
  });

  if (!conversation) {
    throw new ApiError(404, "Conversation not found.");
  }

  const isMember = conversation.members.some((m) => m.userId === user.id);
  if (user.role === "ADMIN" && (isMember || conversation.createdById === user.id)) {
    return conversation;
  }

  if (!isMember) {
    throw new ApiError(
      403,
      "You do not have permission to access this conversation.",
    );
  }

  return conversation;
}

/**
 * Lightweight boolean check used by Socket.IO handlers.
 */
export async function canAccessConversation(
  conversationId: string,
  user: { id: string; role: UserRole },
): Promise<boolean> {
  if (!isValidUuid(conversationId)) return false;

  if (user.role === "ADMIN") {
    const conv = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        OR: [
          { createdById: user.id },
          { members: { some: { userId: user.id } } },
        ],
      },
      select: { id: true },
    });
    return Boolean(conv);
  }

  const membership = await prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId: user.id,
      },
    },
    select: { id: true },
  });

  return Boolean(membership);
}
