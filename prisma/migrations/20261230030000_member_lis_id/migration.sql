-- AlterTable
ALTER TABLE "Member" ADD COLUMN     "lisId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Member_lisId_key" ON "Member"("lisId");

