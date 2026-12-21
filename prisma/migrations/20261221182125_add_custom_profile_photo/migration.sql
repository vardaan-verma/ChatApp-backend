-- AlterTable
ALTER TABLE "User" ADD COLUMN     "customAvatarKey" VARCHAR(255),
ADD COLUMN     "customAvatarProvider" "StorageProviderType",
ADD COLUMN     "customAvatarVersion" INTEGER NOT NULL DEFAULT 0;
