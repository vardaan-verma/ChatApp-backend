import type { Server } from "socket.io";
import authSocket from "../middleware/authSocket.js";
import type { CustomSocket } from "../types/Socket.js";
import { ChatEventEnum } from "../utils/constants.js";
import { socketLogger } from "../utils/socketLogger.js";
import {
  ConnectionHandlers,
  OnlineStatusHandlers,
  TypingHandlers,
  ChatRoomHandlers,
} from "./features/index.js";

const onlineSocketsByUser = new Map<string, Set<string>>();
const adminIds = new Set<string>();

const initializeSocketIO = (io: Server) => {
  io.use(authSocket);

  io.engine.on("connection_error", (err) => {
    socketLogger.error("socket_engine_connection_error", {
      code: err.code,
      message: err.message,
    });
  });

  io.on("connection", async (socket: CustomSocket) => {
    try {
      if (!socket.user) {
        return socket.disconnect(true);
      }

      socketLogger.info("socket_connected", {
        socketId: socket.id,
        userId: socket.user.id,
        role: socket.user.role,
        transport: socket.conn.transport.name,
      });

      OnlineStatusHandlers.setupOnlineStatusHandlers(
        socket,
        onlineSocketsByUser,
        adminIds,
      );
      ConnectionHandlers.setupConnectionHandlers(socket);
      TypingHandlers.setupTypingHandlers(socket);
      ChatRoomHandlers.setupChatRoomHandlers(socket);

      socket.emit(ChatEventEnum.CONNECTED_EVENT, {
        userId: socket.user.id,
      });

      socket.on("disconnect", (reason: string) => {
        socketLogger.info("socket_disconnected", {
          socketId: socket.id,
          userId: socket.user?.id,
          reason,
        });
        OnlineStatusHandlers.handleUserDisconnection(
          socket,
          onlineSocketsByUser,
        );
      });
    } catch (error) {
      socketLogger.error("socket_setup_error", {
        socketId: socket.id,
        userId: socket.user?.id,
        error: error instanceof Error ? error.message : String(error),
      });
      socket.emit(
        ChatEventEnum.SOCKET_ERROR_EVENT,
        (error as Error)?.message || "An error occurred during connection.",
      );
    }
  });
};

const isAnyOtherUserOnline = (
  memberUserIds: string[],
  excludeUserId: string,
): boolean => {
  return memberUserIds.some(
    (uid) => uid !== excludeUserId && (onlineSocketsByUser.get(uid)?.size ?? 0) > 0,
  );
};

const emitSocketEvent = <T>(
  req: { app: { get: (key: string) => Server | undefined } },
  roomId: string,
  event: string,
  payload: T,
): void => {
  const io = req.app.get("io");
  if (io && roomId) {
    io.to(roomId).emit(event, payload);
  }
};

export { initializeSocketIO, emitSocketEvent, isAnyOtherUserOnline };
