import argon2 from "argon2";
import crypto from "crypto";

const USER_ID_REGEX = /^[a-zA-Z0-9_.@-]{3,32}$/;

/**
 * Normalizes a human-readable login User ID (trimmed, lowercase).
 */
export function normalizeUserId(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Validates that a login User ID is 3-32 chars of [a-zA-Z0-9_.@-].
 */
export function isValidUserId(userId: string): boolean {
  return USER_ID_REGEX.test(userId);
}

/**
 * Hashes a plaintext password using Argon2id.
 */
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

/**
 * Verifies a plaintext password against an Argon2id hash.
 */
export async function verifyPassword(
  hash: string,
  password: string,
): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/**
 * Generates a strong random password for admin-created client accounts or resets.
 */
export function generateRandomPassword(length = 14): string {
  const charset =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";
  const bytes = crypto.randomBytes(length);
  let result = "";
  for (let i = 0; i < length; i++) {
    result += charset[bytes[i] % charset.length];
  }
  return result;
}

/**
 * Generates a human-readable candidate User ID (e.g. "client_a7k9m2").
 */
export function generateUserIdCandidate(prefix = "client"): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(6);
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `${prefix}_${suffix}`;
}
