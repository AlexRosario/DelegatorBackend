-- CreateTable
CREATE TABLE "AttentionItem" (
    "id" SERIAL NOT NULL,
    "source" TEXT NOT NULL,
    "billId" TEXT,
    "rank" INTEGER,
    "url" TEXT NOT NULL,
    "headline" TEXT,
    "observedOn" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttentionItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillTitle" (
    "billId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "titleType" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "AttentionItem_source_observedOn_idx" ON "AttentionItem"("source", "observedOn");

-- CreateIndex
CREATE UNIQUE INDEX "AttentionItem_source_billId_observedOn_key" ON "AttentionItem"("source", "billId", "observedOn");

-- CreateIndex
CREATE UNIQUE INDEX "BillTitle_billId_title_key" ON "BillTitle"("billId", "title");

-- AddForeignKey
ALTER TABLE "AttentionItem" ADD CONSTRAINT "AttentionItem_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillTitle" ADD CONSTRAINT "BillTitle_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;

