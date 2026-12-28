-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'EMPLOYEE';

-- CreateEnum
CREATE TYPE "WorkMode" AS ENUM ('ONLINE', 'OFFLINE');

-- CreateEnum
CREATE TYPE "WorkStatus" AS ENUM ('PENDING', 'DONE');

-- CreateTable
CREATE TABLE "WorkLog" (
    "id" UUID NOT NULL,
    "mode" "WorkMode" NOT NULL DEFAULT 'ONLINE',
    "status" "WorkStatus" NOT NULL DEFAULT 'PENDING',
    "employeeId" UUID NOT NULL,
    "clientId" UUID,
    "customerName" VARCHAR(120) NOT NULL,
    "vehicleNumber" VARCHAR(40) NOT NULL,
    "customerContact" VARCHAR(32) NOT NULL,
    "services" TEXT[],
    "otherServiceNote" VARCHAR(255),
    "amountInr" DECIMAL(12,2) NOT NULL,
    "isPaid" BOOLEAN NOT NULL DEFAULT false,
    "paidAt" TIMESTAMP(3),
    "paymentRequestId" UUID,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkLog_mode_status_createdAt_idx" ON "WorkLog"("mode", "status", "createdAt");

-- CreateIndex
CREATE INDEX "WorkLog_employeeId_createdAt_idx" ON "WorkLog"("employeeId", "createdAt");

-- CreateIndex
CREATE INDEX "WorkLog_clientId_status_paymentRequestId_idx" ON "WorkLog"("clientId", "status", "paymentRequestId");

-- CreateIndex
CREATE INDEX "WorkLog_paymentRequestId_idx" ON "WorkLog"("paymentRequestId");

-- AddForeignKey
ALTER TABLE "WorkLog" ADD CONSTRAINT "WorkLog_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkLog" ADD CONSTRAINT "WorkLog_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkLog" ADD CONSTRAINT "WorkLog_paymentRequestId_fkey" FOREIGN KEY ("paymentRequestId") REFERENCES "PaymentRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
