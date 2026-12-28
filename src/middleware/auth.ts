import type { Request, Response, NextFunction } from "express";
import ApiError from "../utils/ApiError.js";
import { isOriginAllowed } from "../config/cors.js";
import { resolveCustomAvatarUrl } from "../utils/avatars.js";
import {
  SESSION_COOKIE_NAME,
  validateSessionToken,
} from "../utils/session.js";

/**
 * Validates the HttpOnly session cookie against Neon PostgreSQL.
 * Rejects missing, expired, revoked sessions and suspended users.
 */
export const authenticate = async (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    if (req.method === "OPTIONS") {
      return next();
    }

    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    if (!rawToken || typeof rawToken !== "string") {
      throw new ApiError(401, "Authentication required.");
    }

    const validated = await validateSessionToken(rawToken);
    if (!validated) {
      throw new ApiError(401, "Invalid or expired session.");
    }

    req.user = {
      ...validated.user,
      avatarId: validated.user.avatarId ?? null,
      adminId: validated.user.adminId ?? null,
      sessionId: validated.sessionId,
      name: validated.user.displayName || validated.user.userId,
      username: validated.user.userId,
      avatarUrl: resolveCustomAvatarUrl(validated.user) || "",
      email: "",
    };

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Requires the authenticated user to have the SUPER_ADMIN role.
 */
export const requireSuperAdmin = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  if (!req.user) {
    return next(new ApiError(401, "Authentication required."));
  }
  if (req.user.role !== "SUPER_ADMIN") {
    return next(new ApiError(403, "Super administrator access required."));
  }
  next();
};

/**
 * Requires the authenticated user to have the ADMIN role.
 */
export const requireAdmin = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  if (!req.user) {
    return next(new ApiError(401, "Authentication required."));
  }
  if (req.user.role !== "ADMIN") {
    return next(new ApiError(403, "Administrator access required."));
  }
  next();
};

/**
 * Requires the authenticated user to be an EMPLOYEE or ADMIN.
 */
export const requireEmployeeOrAdmin = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  if (!req.user) {
    return next(new ApiError(401, "Authentication required."));
  }
  if (req.user.role !== "EMPLOYEE" && req.user.role !== "ADMIN") {
    return next(new ApiError(403, "Employee or administrator access required."));
  }
  next();
};

/**
 * CSRF protection for cookie-authenticated state-changing requests.
 * Verifies the Origin (or Referer) header against configured CLIENT_URL origins.
 */
export const csrfOriginCheck = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);
  if (safeMethods.has(req.method)) {
    return next();
  }

  const origin = req.get("origin");
  const referer = req.get("referer");

  if (origin) {
    if (!isOriginAllowed(origin)) {
      return next(new ApiError(403, "Invalid request origin."));
    }
    return next();
  }

  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isOriginAllowed(refOrigin)) {
        return next(new ApiError(403, "Invalid request referer."));
      }
      return next();
    } catch {
      return next(new ApiError(403, "Invalid request referer."));
    }
  }

  // Non-browser clients without Origin/Referer (e.g., curl/supertest) are allowed only
  // when no session cookie is present (e.g., login); cookie-bearing state changes require Origin/Referer.
  if (req.cookies?.[SESSION_COOKIE_NAME]) {
    return next(new ApiError(403, "Missing Origin header for session request."));
  }

  next();
};
