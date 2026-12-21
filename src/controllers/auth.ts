import type { Request, Response, NextFunction } from "express";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import {
  isValidUserId,
  normalizeUserId,
  verifyPassword,
} from "../utils/password.js";
import { resolveCustomAvatarUrl } from "../utils/avatars.js";
import type { Server as SocketIOServer } from "socket.io";
import {
  clearSessionCookie,
  createUserSession,
  disconnectSessionSockets,
  revokeSessionByToken,
  SESSION_COOKIE_NAME,
  setSessionCookie,
} from "../utils/session.js";

// Precomputed dummy Argon2id hash to prevent user-enumeration via timing side-channel
const DUMMY_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export const login = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const rawUserId =
      typeof req.body?.userId === "string" ? req.body.userId : "";
    const password =
      typeof req.body?.password === "string" ? req.body.password : "";

    const userId = normalizeUserId(rawUserId);
    if (!userId || !password || !isValidUserId(userId)) {
      throw new ApiError(401, "Invalid credentials.");
    }

    const user = await prisma.user.findUnique({
      where: { userId },
    });

    if (!user) {
      await verifyPassword(DUMMY_HASH, password);
      throw new ApiError(401, "Invalid credentials.");
    }

    const passwordValid = await verifyPassword(user.passwordHash, password);
    if (!passwordValid) {
      throw new ApiError(401, "Invalid credentials.");
    }

    if (user.status !== "ACTIVE") {
      throw new ApiError(403, "Account is suspended.");
    }

    const { rawToken } = await createUserSession(user.id, req);

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    setSessionCookie(res, rawToken);

    res.status(200).json(
      new ApiResponse(
        200,
        {
          user: {
            id: user.id,
            userId: user.userId,
            displayName: user.displayName,
            avatarId: user.avatarId,
            avatarUrl: resolveCustomAvatarUrl(user),
            role: user.role,
            status: user.status,
          },
        },
        "Logged in successfully.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const logout = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    if (rawToken && typeof rawToken === "string") {
      const revoked = await revokeSessionByToken(rawToken);
      if (revoked) {
        const io = req.app.get("io") as SocketIOServer | undefined;
        await disconnectSessionSockets(io, revoked.userId, revoked.id);
      }
    }

    clearSessionCookie(res);

    res
      .status(200)
      .json(new ApiResponse(200, null, "Logged out successfully."));
  } catch (error) {
    next(error);
  }
};

export const getMe = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    res.status(200).json(
      new ApiResponse(
        200,
        {
          user: {
            id: req.user.id,
            userId: req.user.userId,
            displayName: req.user.displayName,
            avatarId: req.user.avatarId,
            avatarUrl: req.user.avatarUrl || null,
            role: req.user.role,
            status: req.user.status,
          },
        },
        "Authenticated user retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};
