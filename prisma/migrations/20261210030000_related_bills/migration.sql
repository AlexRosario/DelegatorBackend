-- CreateTable
CREATE TABLE "RelatedBills" (
    "billId" TEXT NOT NULL,
    "related" TEXT[],
    "identical" TEXT[],
    "fetchedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RelatedBills_pkey" PRIMARY KEY ("billId")
);

