-- DropIndex
DROP INDEX "AttentionItem_source_billId_observedOn_key";

-- AlterTable
ALTER TABLE "AttentionItem" ADD COLUMN     "outlet" TEXT,
ADD COLUMN     "publishedAt" TIMESTAMP(3),
ADD COLUMN     "strong" BOOLEAN,
ADD COLUMN     "via" TEXT;

-- CreateTable
CREATE TABLE "GdeltReport" (
    "id" SERIAL NOT NULL,
    "reportDate" DATE NOT NULL,
    "channel" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "costUsd" DOUBLE PRECISION NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GdeltReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GdeltReportRef" (
    "id" SERIAL NOT NULL,
    "reportId" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "quote" TEXT NOT NULL,
    "billId" TEXT,
    "via" TEXT NOT NULL,
    "suggestedBillId" TEXT,

    CONSTRAINT "GdeltReportRef_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GdeltReportTheme" (
    "id" SERIAL NOT NULL,
    "reportId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "quote" TEXT NOT NULL,

    CONSTRAINT "GdeltReportTheme_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillAlias" (
    "id" SERIAL NOT NULL,
    "alias" TEXT NOT NULL,
    "aliasKey" TEXT NOT NULL,
    "billId" TEXT,
    "approved" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillAlias_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SourceStatus" (
    "name" TEXT NOT NULL,
    "lastSuccessAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SourceStatus_pkey" PRIMARY KEY ("name")
);

-- CreateIndex
CREATE UNIQUE INDEX "GdeltReport_reportDate_channel_key" ON "GdeltReport"("reportDate", "channel");

-- CreateIndex
CREATE INDEX "GdeltReportRef_reportId_idx" ON "GdeltReportRef"("reportId");

-- CreateIndex
CREATE INDEX "GdeltReportRef_billId_idx" ON "GdeltReportRef"("billId");

-- CreateIndex
CREATE INDEX "GdeltReportTheme_reportId_idx" ON "GdeltReportTheme"("reportId");

-- CreateIndex
CREATE INDEX "BillAlias_approved_idx" ON "BillAlias"("approved");

-- CreateIndex
CREATE UNIQUE INDEX "BillAlias_aliasKey_billId_key" ON "BillAlias"("aliasKey", "billId");

-- CreateIndex
CREATE INDEX "AttentionItem_observedOn_idx" ON "AttentionItem"("observedOn");

-- CreateIndex
CREATE UNIQUE INDEX "AttentionItem_source_billId_observedOn_url_key" ON "AttentionItem"("source", "billId", "observedOn", "url");

-- AddForeignKey
ALTER TABLE "GdeltReportRef" ADD CONSTRAINT "GdeltReportRef_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "GdeltReport"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GdeltReportRef" ADD CONSTRAINT "GdeltReportRef_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GdeltReportTheme" ADD CONSTRAINT "GdeltReportTheme_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "GdeltReport"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillAlias" ADD CONSTRAINT "BillAlias_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Seed aliases from the GDELT report test (2026-12-09). Each insert is skipped when the bill isn't in this
-- database, so the migration can't fail on the foreign key. Approved = the hand-made list; proposed = needs review.
INSERT INTO "BillAlias" ("alias", "aliasKey", "billId", "approved", "source")
SELECT v.alias, v.key, v.bill, v.approved, v.source
FROM (VALUES
  ('NDAA', 'ndaa', '119-hr-11244', true, 'manual'),
  ('NDA Act', 'nda act', '119-hr-11244', true, 'manual'),
  ('defense authorization bill', 'defense authorization bill', '119-hr-11244', true, 'manual'),
  ('defense policy bill', 'defense policy bill', '119-hr-11244', true, 'manual'),
  ('BAAJA', 'baaja', '119-hr-2347', true, 'manual'),
  ('BAJA', 'baja', '119-hr-2347', true, 'manual'),
  ('Epstein Files Transparency Act 2.0', 'epstein files transparency act 2 0', '119-hr-185', true, 'manual'),
  ('Epstein Files Transparency Act 2', 'epstein files transparency act 2', '119-hr-185', true, 'manual'),
  ('Epstein Files Act 2.0', 'epstein files act 2 0', '119-hr-185', true, 'manual'),
  ('Epstein Act 2.0', 'epstein act 2 0', '119-hr-185', true, 'manual'),
  ('Jeffrey Epstein Transparency Act 2.0', 'jeffrey epstein transparency act 2 0', '119-hr-185', true, 'manual'),
  ('Second Epstein Files Transparency Act', 'second epstein files transparency act', '119-hr-185', true, 'manual'),
  ('farm bill', 'farm bill', '119-s-5871', false, 'proposed'),
  ('stock trading ban', 'stock trading ban', '119-hr-11236', false, 'proposed'),
  ('permitting reform bill', 'permitting reform bill', '119-hr-2347', false, 'proposed'),
  ('AI Overreach Act', 'ai overreach act', '119-s-4456', false, 'proposed'),
  ('American Affordability and Jobs Act', 'american affordability and jobs act', '119-hr-2347', false, 'proposed')
) AS v(alias, key, bill, approved, source)
WHERE EXISTS (SELECT 1 FROM "Bill" b WHERE b."id" = v.bill)
ON CONFLICT ("aliasKey", "billId") DO NOTHING;
