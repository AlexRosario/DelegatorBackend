-- AlterTable
ALTER TABLE "RollCall" ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'actions',
ADD COLUMN     "url" TEXT;

