import "../config/env.js";
import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log:
      process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

/**
 * Verifies connectivity to Neon PostgreSQL with a lightweight query.
 */
export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

/**
 * Idempotently ensures per-Admin WhatsApp OTP & Offline Payment OTP schema
 * exists on startup so Render deployments never fail if migrate deploy was skipped.
 */
export async function ensureWhatsappOtpSchema(): Promise<void> {
  const statements = [
    `DO $$ BEGIN
      CREATE TYPE "WhatsappConnectionStatus" AS ENUM ('DISCONNECTED','CONNECTING','CONNECTED');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;`,
    `DO $$ BEGIN
      CREATE TYPE "WhatsappOtpStatus" AS ENUM ('SENT','FAILED','EXPIRED','VERIFIED');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;`,
    `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "allowOtpBypass" BOOLEAN NOT NULL DEFAULT true;`,
    `ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpPhone" VARCHAR(20);`,
    `ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpVerified" BOOLEAN NOT NULL DEFAULT false;`,
    `ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpBypassReason" VARCHAR(255);`,
    `ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpVerifiedAt" TIMESTAMP(3);`,
    `CREATE TABLE IF NOT EXISTS "WhatsappSession" (
      "id" UUID NOT NULL,
      "adminId" UUID NOT NULL,
      "status" "WhatsappConnectionStatus" NOT NULL DEFAULT 'DISCONNECTED',
      "phoneNumber" VARCHAR(32),
      "displayName" VARCHAR(120),
      "authStateJson" TEXT,
      "lastConnectedAt" TIMESTAMP(3),
      "lastError" VARCHAR(255),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "WhatsappSession_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "WhatsappSession_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "WhatsappSession_adminId_key" ON "WhatsappSession"("adminId");`,
    `CREATE TABLE IF NOT EXISTS "WhatsappOtpJob" (
      "id" UUID NOT NULL,
      "requestId" VARCHAR(64) NOT NULL,
      "sessionId" UUID NOT NULL,
      "adminId" UUID NOT NULL,
      "employeeId" UUID NOT NULL,
      "workIds" TEXT[],
      "phone" VARCHAR(20) NOT NULL,
      "customerName" VARCHAR(120) NOT NULL,
      "amountInr" DECIMAL(12,2) NOT NULL,
      "upiAmountInr" DECIMAL(12,2) NOT NULL DEFAULT 0,
      "cashAmountInr" DECIMAL(12,2) NOT NULL DEFAULT 0,
      "otpHash" VARCHAR(64) NOT NULL,
      "status" "WhatsappOtpStatus" NOT NULL DEFAULT 'SENT',
      "attempts" INTEGER NOT NULL DEFAULT 0,
      "suspiciousRepeatPhone" BOOLEAN NOT NULL DEFAULT false,
      "expiresAt" TIMESTAMP(3) NOT NULL,
      "verifiedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "WhatsappOtpJob_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "WhatsappOtpJob_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "WhatsappSession"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "WhatsappOtpJob_requestId_key" ON "WhatsappOtpJob"("requestId");`,
    `CREATE INDEX IF NOT EXISTS "WhatsappOtpJob_sessionId_status_expiresAt_idx" ON "WhatsappOtpJob"("sessionId", "status", "expiresAt");`,
    `CREATE INDEX IF NOT EXISTS "WhatsappOtpJob_adminId_phone_createdAt_idx" ON "WhatsappOtpJob"("adminId", "phone", "createdAt");`,
    `CREATE INDEX IF NOT EXISTS "WhatsappOtpJob_adminId_createdAt_idx" ON "WhatsappOtpJob"("adminId", "createdAt");`,
  ];

  for (const sql of statements) {
    await prisma.$executeRawUnsafe(sql);
  }
}

/**
 * Gracefully closes the Prisma connection pool.
 */
export async function disconnectPrisma(): Promise<void> {
  await prisma.$disconnect();
}
