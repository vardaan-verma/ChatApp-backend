import type { CustomSocket } from "../../../types/Socket.js";
import { ChatEventEnum } from "../../../utils/constants.js";
import {
  canAccessConversation,
  convRoom,
} from "../../../utils/conversationAuth.js";
import { validateActiveSessionById } from "../../../utils/session.js";
import { socketLogger } from "../../../utils/socketLogger.js";

interface JoinChatPayload {
  chatId?: string;
}

type AckCallback = (response: {
  ok: boolean;
  success: boolean;
  chatId?: string;
  error?: string;
}) => void;

export class ChatRoomHandlers {
  static setupChatRoomHandlers(socket: CustomSocket): void {
    socket.on(
      ChatEventEnum.JOIN_CHAT_EVENT,
      async (payload: JoinChatPayload | string, ack?: AckCallback) => {
        try {
          if (!socket.user) {
            socketLogger.warn("socket_room_join_denied", {
              socketId: socket.id,
              reason: "unauthenticated",
            });
            ack?.({ ok: false, success: false, error: "Authentication required." });
            return;
          }

          const chatId =
            typeof payload === "string" ? payload : payload?.chatId || "";

          // Verify user is ACTIVE and session is unrevoked/unexpired in Neon
          const activeUser = await validateActiveSessionById(
            socket.user.sessionId,
          );

          if (!activeUser) {
            socketLogger.warn("socket_session_invalid_on_join", {
              socketId: socket.id,
              userId: socket.user.id,
              chatId,
            });
            socket.emit(
              ChatEventEnum.SOCKET_ERROR_EVENT,
              "Session expired or account suspended.",
            );
            ack?.({
              ok: false,
              success: false,
              error: "Session expired or account suspended.",
            });
            socket.disconnect(true);
            return;
          }

          const allowed = await canAccessConversation(chatId, {
            id: activeUser.id,
            role: activeUser.role,
          });

          if (!allowed) {
            socketLogger.warn("socket_room_join_denied", {
              socketId: socket.id,
              userId: activeUser.id,
              chatId,
              reason: "access_denied",
            });
            ack?.({
              ok: false,
              success: false,
              error: "Access denied to conversation.",
            });
            return;
          }

          await socket.join(convRoom(chatId));
          socketLogger.info("socket_room_joined", {
            socketId: socket.id,
            userId: activeUser.id,
            chatId,
          });
          ack?.({ ok: true, success: true, chatId });
        } catch (error) {
          socketLogger.error("socket_room_join_error", {
            socketId: socket.id,
            userId: socket.user?.id,
            error: error instanceof Error ? error.message : String(error),
          });
          ack?.({
            ok: false,
            success: false,
            error: "Failed to join conversation room.",
          });
        }
      },
    );

    socket.on(
      ChatEventEnum.LEAVE_CHAT_EVENT,
      async (payload: JoinChatPayload | string) => {
        const chatId =
          typeof payload === "string" ? payload : payload?.chatId || "";
        if (chatId) {
          await socket.leave(convRoom(chatId));
        }
      },
    );

    socket.on(
      ChatEventEnum.MESSAGE_DELIVERED_EVENT,
      async (data: { chatId?: string; messageId?: string }) => {
        try {
          if (!socket.user || !data?.chatId || !data?.messageId) return;
          const allowed = await canAccessConversation(data.chatId, {
            id: socket.user.id,
            role: socket.user.role,
          });
          if (!allowed) return;

          socket.to(convRoom(data.chatId)).emit(
            ChatEventEnum.MESSAGE_DELIVERED_EVENT,
            {
              chatId: data.chatId,
              messageId: data.messageId,
              userId: socket.user.id,
            },
          );
        } catch (error) {
          socketLogger.error("socket_delivered_ack_error", {
            socketId: socket.id,
            userId: socket.user?.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
  }
}
