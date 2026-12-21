import type { CustomSocket } from "../../../types/Socket.js";
import { ChatEventEnum } from "../../../utils/constants.js";
import { userRoom } from "../../../utils/conversationAuth.js";

export class OnlineStatusHandlers {
  static setupOnlineStatusHandlers(
    socket: CustomSocket,
    onlineSocketsByUser: Map<string, Set<string>>,
    adminIds: Set<string>,
  ): void {
    if (!socket.user) return;
    const { id, role } = socket.user;

    void socket.join(userRoom(id));

    if (role === "ADMIN") {
      adminIds.add(id);
      void socket.join("admins");
    }

    let sockets = onlineSocketsByUser.get(id);
    const wasOffline = !sockets || sockets.size === 0;
    if (!sockets) {
      sockets = new Set<string>();
      onlineSocketsByUser.set(id, sockets);
    }
    sockets.add(socket.id);

    const emitPresenceList = () => {
      // Privacy: ADMIN receives all online user IDs; CLIENT only sees online ADMIN IDs
      const onlineUserIds =
        role === "ADMIN"
          ? Array.from(onlineSocketsByUser.keys())
          : Array.from(adminIds).filter((aid) =>
              onlineSocketsByUser.has(aid),
            );
      socket.emit(ChatEventEnum.ONLINE_USERS_LIST_EVENT, { onlineUserIds });
    };

    emitPresenceList();

    socket.on(ChatEventEnum.USER_ONLINE_EVENT, () => {
      emitPresenceList();
    });

    if (wasOffline) {
      if (role === "ADMIN") {
        socket.broadcast.emit(ChatEventEnum.USER_IS_ONLINE_EVENT, {
          userId: id,
        });
      } else {
        socket.to("admins").emit(ChatEventEnum.USER_IS_ONLINE_EVENT, {
          userId: id,
        });
      }
    }
  }

  static handleUserDisconnection(
    socket: CustomSocket,
    onlineSocketsByUser: Map<string, Set<string>>,
  ): void {
    if (!socket.user) return;
    const { id, role } = socket.user;
    const sockets = onlineSocketsByUser.get(id);
    if (!sockets) return;

    sockets.delete(socket.id);
    if (sockets.size === 0) {
      onlineSocketsByUser.delete(id);
      if (role === "ADMIN") {
        socket.broadcast.emit(ChatEventEnum.USER_IS_OFFLINE_EVENT, {
          userId: id,
        });
      } else {
        socket.to("admins").emit(ChatEventEnum.USER_IS_OFFLINE_EVENT, {
          userId: id,
        });
      }
    }
  }
}
