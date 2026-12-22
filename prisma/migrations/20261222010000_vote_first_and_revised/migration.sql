-- Vote history: firstVotedAt (backfilled from the current date, the best we have for existing votes) and revisedAt.
ALTER TABLE "Vote" ADD COLUMN "firstVotedAt" TIMESTAMP(3);
ALTER TABLE "Vote" ADD COLUMN "revisedAt" TIMESTAMP(3);
UPDATE "Vote" SET "firstVotedAt" = "date";
ALTER TABLE "Vote" ALTER COLUMN "firstVotedAt" SET NOT NULL;

-- CreateIndex
CREATE INDEX "BillComment_userId_createdAt_idx" ON "BillComment"("userId", "createdAt");
