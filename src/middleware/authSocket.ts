import type { ExtendedError } from "socket.io";
import type { CustomSocket } from "../types/Socket.js";
import {
  SESSION_COOKIE_NAME,
  validateSessionToken,
} from "../utils/session.js";
import { socketLogger } from "../utils/socketLogger.js";

function parseCookieHeader(
  cookieHeader: string | undefined,
): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    if (key) cookies[key] = val;
  }
  return cookies;
}

export default async (
  socket: CustomSocket,
  next: (err?: ExtendedError) => void,
) => {
  try {
    const cookies = parseCookieHeader(socket.handshake.headers.cookie);
    const authToken =
      typeof socket.handshake.auth?.token === "string"
        ? socket.handshake.auth.token.trim()
        : "";
    const rawToken = cookies[SESSION_COOKIE_NAME] || authToken;

    if (!rawToken) {
      socketLogger.warn("socket_auth_failed", {
        socketId: socket.id,
        reason: "missing_session_cookie",
        ip: socket.handshake.address,
      });
      return next(new Error("Authentication required."));
    }

    const validated = await validateSessionToken(rawToken);
    if (!validated) {
      socketLogger.warn("socket_auth_failed", {
        socketId: socket.id,
        reason: "invalid_or_expired_session",
        ip: socket.handshake.address,
      });
      return next(new Error("Invalid or expired session."));
    }

    socket.user = {
      ...validated.user,
      sessionId: validated.sessionId,
    };
    next();
  } catch (error) {
    socketLogger.error("socket_auth_error", {
      socketId: socket.id,
      error: error instanceof Error ? error.message : String(error),
    });
    next(new Error("Internal server error during socket authentication."));
  }
};
