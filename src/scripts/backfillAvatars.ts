import "../config/env.js";
import { disconnectPrisma } from "../database/prisma.js";
import { backfillMissingAvatars } from "../utils/avatars.js";

async function main() {
  try {
    const result = await backfillMissingAvatars();
    console.log(
      `Avatar backfill complete: ${result.updatedAdmins} admin(s), ${result.updatedClients} client(s) updated.`,
    );
  } finally {
    await disconnectPrisma();
  }
}

main().catch((err) => {
  console.error("Avatar backfill failed:", err);
  process.exit(1);
});
