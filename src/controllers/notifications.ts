import type { Request, Response, NextFunction } from "express";
import { prisma } from "../database/prisma.js";
import ApiError from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";

export const registerFcmToken = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    const token =
      typeof req.body?.token === "string"
        ? req.body.token.trim()
        : typeof req.query?.token === "string"
          ? req.query.token.trim()
          : "";
    const rawPlatform =
      typeof req.body?.platform === "string"
        ? req.body.platform.trim().toUpperCase()
        : "";

    if (!token || token.length < 20 || token.length > 4096) {
      throw new ApiError(400, "Valid FCM token is required.");
    }
    if (rawPlatform !== "WEB" && rawPlatform !== "ANDROID") {
      throw new ApiError(400, "Platform must be WEB or ANDROID.");
    }

    await prisma.fcmToken.upsert({
      where: { token },
      create: {
        userId: req.user.id,
        token,
        platform: rawPlatform,
      },
      update: {
        userId: req.user.id,
        platform: rawPlatform,
      },
    });

    res
      .status(200)
      .json(new ApiResponse(200, null, "Notification token registered."));
  } catch (error) {
    next(error);
  }
};

export const unregisterFcmToken = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.user) {
      throw new ApiError(401, "Authentication required.");
    }

    const token =
      typeof req.body?.token === "string"
        ? req.body.token.trim()
        : typeof req.query?.token === "string"
          ? req.query.token.trim()
          : "";
    if (token) {
      await prisma.fcmToken.deleteMany({
        where: { token, userId: req.user.id },
      });
    }

    res
      .status(200)
      .json(new ApiResponse(200, null, "Notification token removed."));
  } catch (error) {
    next(error);
  }
};
