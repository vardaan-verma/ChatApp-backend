-- CreateEnum
CREATE TYPE "WhatsappConnectionStatus" AS ENUM ('DISCONNECTED', 'CONNECTING', 'CONNECTED');

-- CreateEnum
CREATE TYPE "WhatsappOtpStatus" AS ENUM ('SENT', 'FAILED', 'EXPIRED', 'VERIFIED');

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "allowOtpBypass" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpPhone" VARCHAR(20);
ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpBypassReason" VARCHAR(255);
ALTER TABLE "WorkLog" ADD COLUMN IF NOT EXISTS "otpVerifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "WhatsappSession" (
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

    CONSTRAINT "WhatsappSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsappOtpJob" (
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

    CONSTRAINT "WhatsappOtpJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsappSession_adminId_key" ON "WhatsappSession"("adminId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsappOtpJob_requestId_key" ON "WhatsappOtpJob"("requestId");

-- CreateIndex
CREATE INDEX "WhatsappOtpJob_sessionId_status_expiresAt_idx" ON "WhatsappOtpJob"("sessionId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "WhatsappOtpJob_adminId_phone_createdAt_idx" ON "WhatsappOtpJob"("adminId", "phone", "createdAt");

-- CreateIndex
CREATE INDEX "WhatsappOtpJob_adminId_createdAt_idx" ON "WhatsappOtpJob"("adminId", "createdAt");

-- AddForeignKey
ALTER TABLE "WhatsappSession" ADD CONSTRAINT "WhatsappSession_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsappOtpJob" ADD CONSTRAINT "WhatsappOtpJob_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "WhatsappSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
