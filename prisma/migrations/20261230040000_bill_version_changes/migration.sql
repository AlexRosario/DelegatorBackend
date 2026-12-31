-- AlterTable
ALTER TABLE "Bill" ADD COLUMN     "aiChanges" JSONB,
ADD COLUMN     "aiChangesQueuedAt" TIMESTAMP(3),
ADD COLUMN     "aiChangesToVersion" TEXT,
ADD COLUMN     "textVersionList" JSONB;

