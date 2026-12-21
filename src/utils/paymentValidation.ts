import ApiError from "./ApiError.js";

export const MAX_QR_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_AMOUNT_PAISE = 1_000_000_000; // ₹10,000,000.00 (1 Crore INR max safety limit)

/**
 * Validates and normalizes an INR monetary amount string/number into a strict
 * two-decimal string suitable for Prisma Decimal(12, 2) without float drift.
 */
export function parseInrAmount(raw: unknown): string {
  if (typeof raw !== "string" && typeof raw !== "number") {
    throw new ApiError(400, "Valid payment amount in INR is required.");
  }

  const trimmed = String(raw).trim().replace(/,/g, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new ApiError(
      400,
      "Amount must be a positive number with at most 2 decimal places.",
    );
  }

  const [wholePart, fracPart = ""] = trimmed.split(".");
  const normalizedFrac = fracPart.padEnd(2, "0");
  const paise = BigInt(wholePart) * 100n + BigInt(normalizedFrac);

  if (paise <= 0n) {
    throw new ApiError(400, "Amount must be greater than zero.");
  }

  if (paise > BigInt(MAX_AMOUNT_PAISE)) {
    throw new ApiError(
      400,
      "Amount exceeds maximum allowed limit (₹1,00,00,000.00).",
    );
  }

  const cleanWhole = BigInt(wholePart).toString();
  return `${cleanWhole}.${normalizedFrac}`;
}
