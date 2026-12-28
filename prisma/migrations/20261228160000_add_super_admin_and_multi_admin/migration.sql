-- Add SUPER_ADMIN to UserRole enum
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'SUPER_ADMIN';

-- Add adminId column to User for multi-admin tenant isolation
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "adminId" UUID;

-- Backfill existing CLIENT and EMPLOYEE users to the existing primary ADMIN
UPDATE "User"
SET "adminId" = (
  SELECT "id" FROM "User" WHERE "role" = 'ADMIN' ORDER BY "createdAt" ASC LIMIT 1
)
WHERE "role" IN ('CLIENT', 'EMPLOYEE') AND "adminId" IS NULL;

-- Add foreign key and index
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'User_adminId_fkey'
  ) THEN
    ALTER TABLE "User"
      ADD CONSTRAINT "User_adminId_fkey"
      FOREIGN KEY ("adminId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "User_adminId_role_status_idx" ON "User"("adminId", "role", "status");
