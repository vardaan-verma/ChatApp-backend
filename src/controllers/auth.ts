import type { Request, Response, NextFunction } from "express";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import {
  hashPassword,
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
      include: {
        admin: {
          select: {
            id: true,
            status: true,
          },
        },
      },
    });

    if (!user) {
      await verifyPassword(DUMMY_HASH, password);
      throw new ApiError(401, "Invalid credentials.");
    }

    // Check admin suspension before password check so suspended admins (whose password is rotated on suspend)
    // and employees/clients under a suspended admin always see "Admin suspended".
    if (user.role === "ADMIN" && user.status !== "ACTIVE") {
      throw new ApiError(403, "Admin suspended");
    }

    if (
      (user.role === "CLIENT" || user.role === "EMPLOYEE") &&
      user.admin &&
      user.admin.status !== "ACTIVE"
    ) {
      throw new ApiError(403, "Admin suspended");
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
            adminId: user.adminId,
          },
          socketToken: rawToken,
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

    const rawToken =
      typeof req.cookies?.[SESSION_COOKIE_NAME] === "string"
        ? req.cookies[SESSION_COOKIE_NAME]
        : null;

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
            adminId: req.user.adminId ?? null,
          },
          socketToken: rawToken,
        },
        "Authenticated user retrieved.",
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const changePassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    const currentPassword =
      typeof req.body?.currentPassword === "string"
        ? req.body.currentPassword
        : "";
    const newPassword =
      typeof req.body?.newPassword === "string" ? req.body.newPassword : "";

    if (!currentPassword || !newPassword) {
      throw new ApiError(
        400,
        "Current password and new password are required.",
      );
    }

    if (newPassword.length < 8 || newPassword.length > 128) {
      throw new ApiError(
        400,
        "New password must be between 8 and 128 characters.",
      );
    }

    if (newPassword === currentPassword) {
      throw new ApiError(
        400,
        "New password must be different from your current password.",
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, passwordHash: true, status: true },
    });

    if (!user || user.status !== "ACTIVE") {
      throw new ApiError(403, "Account is not active.");
    }

    const valid = await verifyPassword(user.passwordHash, currentPassword);
    if (!valid) {
      throw new ApiError(401, "Current password is incorrect.");
    }

    const passwordHash = await hashPassword(newPassword);
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash },
    });

    res
      .status(200)
      .json(new ApiResponse(200, null, "Password updated successfully."));
  } catch (error) {
    next(error);
  }
};
