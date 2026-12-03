-- AlterTable (additive only; legacy plainSummary* columns are dropped in a later migration)
ALTER TABLE "Bill" ADD COLUMN     "aiSummary" JSONB,
ADD COLUMN     "aiSummaryTextVersion" TEXT;
