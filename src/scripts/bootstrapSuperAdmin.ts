import "../config/env.js";
import readline from "readline";
import { disconnectPrisma, prisma } from "../database/prisma.js";
import {
  hashPassword,
  isValidUserId,
  normalizeUserId,
} from "../utils/password.js";
import { ADMIN_DEDICATED_AVATAR_ID } from "../utils/avatars.js";

function promptInput(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main() {
  try {
    const existing = await prisma.user.findFirst({
      where: { role: "SUPER_ADMIN" },
      select: { id: true, userId: true },
    });

    if (existing) {
      console.log(
        `A Super Admin account already exists (userId: ${existing.userId}). Aborting bootstrap.`,
      );
      process.exit(0);
    }

    const rawUserId =
      process.env.SUPER_ADMIN_USER_ID ||
      (await promptInput("Enter Super Admin User ID (e.g. superadmin): "));
    const userId = normalizeUserId(rawUserId);

    if (!isValidUserId(userId)) {
      console.error(
        "Invalid User ID. Must be 3-32 characters (letters, numbers, hyphens, underscores).",
      );
      process.exit(1);
    }

    const password =
      process.env.SUPER_ADMIN_PASSWORD ||
      (await promptInput("Enter Super Admin password (min 8 chars): "));

    if (!password || password.length < 8) {
      console.error("Password must be at least 8 characters long.");
      process.exit(1);
    }

    const displayName =
      process.env.SUPER_ADMIN_DISPLAY_NAME?.trim() || "Super Administrator";
    const passwordHash = await hashPassword(password);

    const superAdmin = await prisma.user.create({
      data: {
        userId,
        displayName,
        avatarId: ADMIN_DEDICATED_AVATAR_ID,
        passwordHash,
        role: "SUPER_ADMIN",
        status: "ACTIVE",
      },
      select: {
        id: true,
        userId: true,
        displayName: true,
        role: true,
        status: true,
      },
    });

    console.log("Super Admin account created successfully:");
    console.log(
      `  id=${superAdmin.id} userId=${superAdmin.userId} role=${superAdmin.role}`,
    );
  } finally {
    await disconnectPrisma();
  }
}

main().catch((err) => {
  console.error("Super Admin bootstrap failed:", err);
  process.exit(1);
});
