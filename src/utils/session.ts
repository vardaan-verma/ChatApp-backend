import crypto from "crypto";
import type { Request, Response } from "express";
import type { Server as SocketIOServer } from "socket.io";
import { prisma } from "../database/prisma.js";

export const SESSION_COOKIE_NAME = "weechat_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const SESSION_RENEW_THRESHOLD_MS = 15 * 24 * 60 * 60 * 1000; // 15 days

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function getCookieOptions() {
  const isProd = process.env.NODE_ENV === "production";
  const sameSiteEnv = process.env.COOKIE_SAME_SITE?.toLowerCase();
  const sameSite: "lax" | "strict" | "none" =
    sameSiteEnv === "none"
      ? "none"
      : sameSiteEnv === "strict"
        ? "strict"
        : "lax";
  const domain = process.env.COOKIE_DOMAIN?.trim() || undefined;

  return {
    httpOnly: true,
    secure: isProd || sameSite === "none",
    sameSite,
    path: "/",
    maxAge: SESSION_TTL_MS,
    ...(domain ? { domain } : {}),
  };
}

export function setSessionCookie(res: Response, rawToken: string): void {
  res.cookie(SESSION_COOKIE_NAME, rawToken, getCookieOptions());
}

export function clearSessionCookie(res: Response): void {
  const opts = getCookieOptions();
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: opts.httpOnly,
    secure: opts.secure,
    sameSite: opts.sameSite,
    path: opts.path,
    ...(opts.domain ? { domain: opts.domain } : {}),
  });
}

export async function createUserSession(userId: string, req: Request) {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  const session = await prisma.session.create({
    data: {
      tokenHash,
      userId,
      expiresAt,
      userAgent: req.get("user-agent")?.slice(0, 255) || null,
      ipAddress: (req as Request & { clientIp?: string }).clientIp || req.ip || null,
    },
  });

  return { rawToken, session };
}

export async function validateSessionToken(rawToken: string) {
  const tokenHash = hashSessionToken(rawToken);
  const now = new Date();

  const session = await prisma.session.findUnique({
    where: { tokenHash },
    include: {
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
          adminId: true,
          admin: {
            select: {
              status: true,
            },
          },
        },
      },
    },
  });

  if (!session) return null;
  if (session.revokedAt !== null) return null;
  if (session.expiresAt <= now) return null;
  if (session.user.status !== "ACTIVE") return null;
  if (session.user.adminId && session.user.admin?.status !== "ACTIVE") {
    return null;
  }

  // Sliding renewal: extend active sessions automatically so active users aren't logged out
  if (session.expiresAt.getTime() - now.getTime() < SESSION_RENEW_THRESHOLD_MS) {
    const newExpiry = new Date(now.getTime() + SESSION_TTL_MS);
    prisma.session
      .update({
        where: { id: session.id },
        data: { expiresAt: newExpiry },
      })
      .catch(() => {});
  }

  return {
    sessionId: session.id,
    user: session.user,
  };
}

export async function validateActiveSessionById(sessionId: string) {
  const now = new Date();
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: {
      user: {
        select: {
          id: true,
          role: true,
          status: true,
          adminId: true,
          admin: {
            select: {
              status: true,
            },
          },
        },
      },
    },
  });

  if (!session) return null;
  if (session.revokedAt !== null) return null;
  if (session.expiresAt <= now) return null;
  if (session.user.status !== "ACTIVE") return null;
  if (session.user.adminId && session.user.admin?.status !== "ACTIVE") {
    return null;
  }

  // Sliding renewal: extend active sessions automatically so active users aren't logged out
  if (session.expiresAt.getTime() - now.getTime() < SESSION_RENEW_THRESHOLD_MS) {
    const newExpiry = new Date(now.getTime() + SESSION_TTL_MS);
    prisma.session
      .update({
        where: { id: session.id },
        data: { expiresAt: newExpiry },
      })
      .catch(() => {});
  }

  return session.user;
}

export async function revokeSessionByToken(
  rawToken: string,
): Promise<{ id: string; userId: string } | null> {
  const tokenHash = hashSessionToken(rawToken);
  const existing = await prisma.session.findUnique({
    where: { tokenHash },
    select: { id: true, userId: true, revokedAt: true },
  });
  if (!existing || existing.revokedAt) return null;

  await prisma.session.updateMany({
    where: { tokenHash, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return { id: existing.id, userId: existing.userId };
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  await prisma.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export function disconnectUserSockets(
  io: SocketIOServer | undefined,
  userId: string,
): void {
  if (!io) return;
  io.in(`user:${userId}`).disconnectSockets(true);
}

export async function disconnectSessionSockets(
  io: SocketIOServer | undefined,
  userId: string,
  sessionId: string,
): Promise<void> {
  if (!io) return;
  const sockets = await io.in(`user:${userId}`).fetchSockets();
  for (const s of sockets) {
    const sUser = (s as unknown as { user?: { sessionId?: string } }).user;
    if (sUser?.sessionId === sessionId) {
      s.disconnect(true);
    }
  }
}
