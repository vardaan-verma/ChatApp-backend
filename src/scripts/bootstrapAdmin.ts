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
    const existingAdmin = await prisma.user.findFirst({
      where: { role: "ADMIN" },
      select: { id: true, userId: true },
    });

    if (existingAdmin) {
      console.log(
        `An administrator account already exists (userId: ${existingAdmin.userId}). Aborting bootstrap.`,
      );
      process.exit(0);
    }

    const rawUserId =
      process.env.ADMIN_BOOTSTRAP_USER_ID ||
      (await promptInput("Enter initial administrator User ID: "));
    const userId = normalizeUserId(rawUserId);

    if (!isValidUserId(userId)) {
      console.error(
        "Invalid User ID. Must be 3-32 characters (letters, numbers, hyphens, underscores).",
      );
      process.exit(1);
    }

    const password =
      process.env.ADMIN_BOOTSTRAP_PASSWORD ||
      (await promptInput(
        "Enter initial administrator password (min 12 chars recommended): ",
      ));

    if (!password || password.length < 8) {
      console.error("Password must be at least 8 characters long.");
      process.exit(1);
    }

    const displayName =
      process.env.ADMIN_BOOTSTRAP_DISPLAY_NAME?.trim() || "Administrator";

    const passwordHash = await hashPassword(password);

    const admin = await prisma.user.create({
      data: {
        userId,
        displayName,
        avatarId: ADMIN_DEDICATED_AVATAR_ID,
        passwordHash,
        role: "ADMIN",
        status: "ACTIVE",
      },
      select: {
        id: true,
        userId: true,
        displayName: true,
        avatarId: true,
        role: true,
        status: true,
      },
    });

    console.log("Administrator account created successfully:");
    console.log(
      `  id=${admin.id} userId=${admin.userId} role=${admin.role} status=${admin.status}`,
    );
    console.log(
      "Reminder: Remove ADMIN_BOOTSTRAP_PASSWORD from local env files after setup.",
    );
  } finally {
    await disconnectPrisma();
  }
}

main().catch((err) => {
  console.error("Bootstrap failed:", err);
  process.exit(1);
});
