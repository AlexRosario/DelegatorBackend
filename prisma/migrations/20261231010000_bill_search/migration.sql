-- CreateTable
CREATE TABLE "BillSearch" (
    "billId" TEXT NOT NULL,
    "doc" tsvector NOT NULL,
    "hasText" BOOLEAN NOT NULL DEFAULT false,
    "refreshedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillSearch_pkey" PRIMARY KEY ("billId")
);

-- AddForeignKey
ALTER TABLE "BillSearch" ADD CONSTRAINT "BillSearch_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Full-text search over the weighted document (GET /bills?text=).
CREATE INDEX "BillSearch_doc_idx" ON "BillSearch" USING GIN ("doc");
