-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'PAID', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentAuditAction" AS ENUM ('QR_UPLOADED', 'QR_ACTIVATED', 'QR_DEACTIVATED', 'QR_ARCHIVED', 'QR_DELETED', 'PAYMENT_ASSIGNED', 'PAYMENT_REPLACED', 'PAYMENT_APPROVED', 'PAYMENT_CANCELLED', 'PAYMENT_CORRECTED');

-- CreateTable
CREATE TABLE "PaymentQRCode" (
    "id" UUID NOT NULL,
    "label" VARCHAR(120) NOT NULL,
    "storageKey" VARCHAR(255) NOT NULL,
    "storageProvider" "StorageProviderType" NOT NULL DEFAULT 'LOCAL',
    "mimeType" VARCHAR(64) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentQRCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentRequest" (
    "id" UUID NOT NULL,
    "clientId" UUID,
    "clientUserIdSnapshot" VARCHAR(32) NOT NULL,
    "clientDisplayNameSnapshot" VARCHAR(100),
    "amountInr" DECIMAL(12,2) NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "qrCodeId" UUID,
    "replacedById" UUID,
    "createdById" UUID,
    "approvedAt" TIMESTAMP(3),
    "approvedById" UUID,
    "approvedByName" VARCHAR(100),
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" UUID,
    "cancelledByName" VARCHAR(100),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentAuditLog" (
    "id" UUID NOT NULL,
    "action" "PaymentAuditAction" NOT NULL,
    "actorId" UUID,
    "actorUserId" VARCHAR(32) NOT NULL,
    "targetUserId" UUID,
    "qrCodeId" UUID,
    "paymentRequestId" UUID,
    "amountInr" DECIMAL(12,2),
    "details" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentQRCode_storageKey_key" ON "PaymentQRCode"("storageKey");

-- CreateIndex
CREATE INDEX "PaymentQRCode_isActive_isArchived_idx" ON "PaymentQRCode"("isActive", "isArchived");

-- CreateIndex
CREATE INDEX "PaymentQRCode_createdAt_idx" ON "PaymentQRCode"("createdAt");

-- CreateIndex
CREATE INDEX "PaymentRequest_clientId_status_createdAt_idx" ON "PaymentRequest"("clientId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentRequest_status_createdAt_idx" ON "PaymentRequest"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentRequest_createdAt_idx" ON "PaymentRequest"("createdAt");

-- CreateIndex
CREATE INDEX "PaymentAuditLog_paymentRequestId_createdAt_idx" ON "PaymentAuditLog"("paymentRequestId", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentAuditLog_targetUserId_createdAt_idx" ON "PaymentAuditLog"("targetUserId", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentAuditLog_createdAt_idx" ON "PaymentAuditLog"("createdAt");

-- AddForeignKey
ALTER TABLE "PaymentQRCode" ADD CONSTRAINT "PaymentQRCode_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRequest" ADD CONSTRAINT "PaymentRequest_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRequest" ADD CONSTRAINT "PaymentRequest_qrCodeId_fkey" FOREIGN KEY ("qrCodeId") REFERENCES "PaymentQRCode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRequest" ADD CONSTRAINT "PaymentRequest_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRequest" ADD CONSTRAINT "PaymentRequest_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentRequest" ADD CONSTRAINT "PaymentRequest_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAuditLog" ADD CONSTRAINT "PaymentAuditLog_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAuditLog" ADD CONSTRAINT "PaymentAuditLog_qrCodeId_fkey" FOREIGN KEY ("qrCodeId") REFERENCES "PaymentQRCode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAuditLog" ADD CONSTRAINT "PaymentAuditLog_paymentRequestId_fkey" FOREIGN KEY ("paymentRequestId") REFERENCES "PaymentRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Database-level guarantee: at most ONE globally active payment QR code at any time
CREATE UNIQUE INDEX "payment_qr_single_active_idx"
ON "PaymentQRCode" ("isActive")
WHERE "isActive" = true;

-- Database-level guarantee: at most ONE active (PENDING) payment request per client
CREATE UNIQUE INDEX "payment_request_one_pending_per_client_idx"
ON "PaymentRequest" ("clientId")
WHERE "status" = 'PENDING' AND "clientId" IS NOT NULL;
