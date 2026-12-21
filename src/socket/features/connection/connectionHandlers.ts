import type { CustomSocket } from "../../../types/Socket.js";
import { ChatEventEnum } from "../../../utils/constants.js";
import { socketLogger } from "../../../utils/socketLogger.js";

type PingAck = (res: { timestamp: number }) => void;

export class ConnectionHandlers {
  static setupConnectionHandlers(socket: CustomSocket): void {
    // Support both socket.emit("ping", cb) and socket.emit("ping", payload, cb)
    socket.on("ping", (arg1?: unknown, arg2?: PingAck) => {
      const callback =
        typeof arg1 === "function"
          ? (arg1 as PingAck)
          : typeof arg2 === "function"
            ? arg2
            : undefined;
      if (callback) {
        callback({ timestamp: Date.now() });
      }
    });

    socket.on("error", (error: Error) => {
      socketLogger.error("socket_runtime_error", {
        socketId: socket.id,
        userId: socket.user?.id,
        error: error.message || "Socket error occurred.",
      });
      socket.emit(
        ChatEventEnum.SOCKET_ERROR_EVENT,
        error.message || "Socket error occurred.",
      );
    });
  }
}
