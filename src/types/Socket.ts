import type { UserRole, UserStatus } from "@prisma/client";
import type { Socket } from "socket.io";

export interface SocketUser {
  id: string;
  userId: string;
  displayName: string | null;
  role: UserRole;
  status: UserStatus;
  sessionId: string;
}

export interface CustomSocket extends Socket {
  user?: SocketUser;
}
