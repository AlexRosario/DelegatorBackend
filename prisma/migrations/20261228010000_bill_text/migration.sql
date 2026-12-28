-- CreateTable
CREATE TABLE "BillText" (
    "billId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillText_pkey" PRIMARY KEY ("billId","version")
);

-- AddForeignKey
ALTER TABLE "BillText" ADD CONSTRAINT "BillText_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;

