import type { UserRole, UserStatus } from "@prisma/client";

export interface AuthenticatedUser {
  id: string;
  userId: string;
  displayName: string | null;
  avatarId: string | null;
  role: UserRole;
  status: UserStatus;
  adminId?: string | null;
  sessionId: string;
  // Legacy fields kept until Phase 3 removes old Mongo controllers
  name: string;
  avatarUrl: string;
  email: string;
  username: string;
}

export interface JwtPayload {
  id: string;
  name: string;
  avatarUrl: string;
  email: string;
  username: string;
  role: string;
  exp: number;
  iat: number;
}

declare module "express" {
  interface Request {
    user?: AuthenticatedUser;
  }
}
