-- CreateEnum
CREATE TYPE "BillEventType" AS ENUM ('reported', 'passedHouse', 'passedSenate', 'passedBoth', 'toPresident', 'signed', 'vetoed');

-- CreateTable
CREATE TABLE "BillEvent" (
    "id" SERIAL NOT NULL,
    "billId" TEXT NOT NULL,
    "type" "BillEventType" NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BillEvent_date_idx" ON "BillEvent"("date");

-- CreateIndex
CREATE UNIQUE INDEX "BillEvent_billId_type_date_key" ON "BillEvent"("billId", "type", "date");

-- AddForeignKey
ALTER TABLE "BillEvent" ADD CONSTRAINT "BillEvent_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

