import dotenv from "dotenv";
import fs from "fs";
import path from "path";

let loaded = false;

/**
 * Loads environment variables from `.env.local` (if present) and `.env` (fallback)
 * without overwriting already-exported process environment variables.
 */
export function loadEnv(): void {
  if (loaded) return;
  loaded = true;

  const cwd = process.cwd();
  const envLocalPath = path.resolve(cwd, ".env.local");
  const envPath = path.resolve(cwd, ".env");

  if (fs.existsSync(envLocalPath)) {
    dotenv.config({ path: envLocalPath });
  }
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
}

loadEnv();
