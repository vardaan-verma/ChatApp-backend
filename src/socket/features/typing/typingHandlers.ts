import type { CustomSocket } from "../../../types/Socket.js";
import { ChatEventEnum } from "../../../utils/constants.js";
import {
  canAccessConversation,
  convRoom,
} from "../../../utils/conversationAuth.js";

interface TypingPayload {
  chatId?: string;
}

export class TypingHandlers {
  static setupTypingHandlers(socket: CustomSocket): void {
    const handleTypingEvent = async (
      eventName: string,
      data: TypingPayload,
    ) => {
      if (!socket.user || !data?.chatId) return;

      const room = convRoom(data.chatId);
      if (!socket.rooms.has(room)) return;

      const allowed = await canAccessConversation(data.chatId, {
        id: socket.user.id,
        role: socket.user.role,
      });
      if (!allowed) {
        await socket.leave(room);
        return;
      }

      socket.to(room).emit(eventName, {
        chatId: data.chatId,
        userId: socket.user.id,
        displayName: socket.user.displayName || socket.user.userId,
      });
    };

    socket.on(ChatEventEnum.TYPING_EVENT, (data: TypingPayload) => {
      void handleTypingEvent(ChatEventEnum.TYPING_EVENT, data);
    });

    socket.on(ChatEventEnum.STOP_TYPING_EVENT, (data: TypingPayload) => {
      void handleTypingEvent(ChatEventEnum.STOP_TYPING_EVENT, data);
    });
  }
}
