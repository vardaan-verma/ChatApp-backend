import type { PrismaClient } from "@prisma/client";
import { prisma } from "../database/prisma.js";

export const ADMIN_DEDICATED_AVATAR_ID = "avatar-20";

export const CLIENT_AVATAR_IDS = Array.from(
  { length: 19 },
  (_, idx) => `avatar-${String(idx + 1).padStart(2, "0")}`,
);

export const ALL_AVATAR_IDS = [...CLIENT_AVATAR_IDS, ADMIN_DEDICATED_AVATAR_ID];

const ALL_AVATAR_SET = new Set(ALL_AVATAR_IDS);

export function isValidAvatarId(avatarId: string): boolean {
  return ALL_AVATAR_SET.has(avatarId);
}

/**
 * Resolves the backend-proxied, versioned custom profile photo path when set,
 * or null if the user uses their illustrated SVG avatar.
 */
export function resolveCustomAvatarUrl(user: {
  id?: string | null;
  customAvatarKey?: string | null;
  customAvatarVersion?: number | null;
}): string | null {
  if (!user.id || !user.customAvatarKey) {
    return null;
  }
  const version = user.customAvatarVersion ?? 1;
  return `/api/v1/users/${user.id}/avatar?v=${version}`;
}

/**
 * Picks the next persistent avatar for a client account, preferring unused
 * client avatars first before falling back to the least-used avatar.
 */
export async function pickNextClientAvatarId(
  db: Pick<PrismaClient, "user"> = prisma,
): Promise<string> {
  const counts = new Map<string, number>();
  for (const id of CLIENT_AVATAR_IDS) {
    counts.set(id, 0);
  }

  const existing = await db.user.groupBy({
    by: ["avatarId"],
    where: {
      role: "CLIENT",
      avatarId: { not: null },
    },
    _count: { avatarId: true },
  });

  for (const row of existing) {
    if (row.avatarId && counts.has(row.avatarId)) {
      counts.set(row.avatarId, row._count.avatarId);
    }
  }

  // First pass: prefer any completely unused avatar
  for (const id of CLIENT_AVATAR_IDS) {
    if ((counts.get(id) ?? 0) === 0) {
      return id;
    }
  }

  // All 19 client avatars used at least once: pick the least-used one
  let bestId = CLIENT_AVATAR_IDS[0];
  let bestCount = counts.get(bestId) ?? 0;
  for (const id of CLIENT_AVATAR_IDS) {
    const c = counts.get(id) ?? 0;
    if (c < bestCount) {
      bestId = id;
      bestCount = c;
    }
  }

  return bestId;
}

/**
 * Assigns persistent avatars to any existing users missing one without
 * overwriting users who already have an avatarId.
 */
export async function backfillMissingAvatars(
  db: PrismaClient = prisma,
): Promise<{ updatedAdmins: number; updatedClients: number }> {
  let updatedAdmins = 0;
  let updatedClients = 0;

  const adminsWithoutAvatar = await db.user.findMany({
    where: { role: "ADMIN", avatarId: null },
    select: { id: true },
  });

  for (const admin of adminsWithoutAvatar) {
    await db.user.update({
      where: { id: admin.id },
      data: { avatarId: ADMIN_DEDICATED_AVATAR_ID },
    });
    updatedAdmins++;
  }

  const clientsWithoutAvatar = await db.user.findMany({
    where: { role: "CLIENT", avatarId: null },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });

  for (const client of clientsWithoutAvatar) {
    const nextAvatar = await pickNextClientAvatarId(db);
    await db.user.update({
      where: { id: client.id },
      data: { avatarId: nextAvatar },
    });
    updatedClients++;
  }

  return { updatedAdmins, updatedClients };
}
