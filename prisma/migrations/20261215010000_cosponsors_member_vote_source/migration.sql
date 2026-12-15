-- AlterTable
ALTER TABLE "MemberVote" ADD COLUMN     "rollCallId" INTEGER;

-- CreateTable
CREATE TABLE "BillCosponsor" (
    "billId" TEXT NOT NULL,
    "bioguideId" TEXT NOT NULL,
    "sponsorshipDate" TIMESTAMP(3) NOT NULL,
    "withdrawnDate" TIMESTAMP(3),
    "isOriginal" BOOLEAN NOT NULL,

    CONSTRAINT "BillCosponsor_pkey" PRIMARY KEY ("billId","bioguideId")
);

-- CreateIndex
CREATE INDEX "BillCosponsor_bioguideId_idx" ON "BillCosponsor"("bioguideId");

-- CreateIndex
CREATE INDEX "MemberVote_bioguideId_billId_idx" ON "MemberVote"("bioguideId", "billId");

-- AddForeignKey
ALTER TABLE "BillCosponsor" ADD CONSTRAINT "BillCosponsor_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;

