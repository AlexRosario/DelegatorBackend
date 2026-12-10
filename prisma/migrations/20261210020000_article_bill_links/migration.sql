-- CreateTable
CREATE TABLE "NewsArticle" (
    "url" TEXT NOT NULL,
    "outlet" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "feedText" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pageText" TEXT,
    "pageStatus" TEXT,
    "pageFetchedAt" TIMESTAMP(3),

    CONSTRAINT "NewsArticle_pkey" PRIMARY KEY ("url")
);

-- CreateTable
CREATE TABLE "ArticleBillLink" (
    "id" SERIAL NOT NULL,
    "url" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "outlet" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "method" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "chosenBillId" TEXT,
    "candidates" TEXT[],
    "identifier" TEXT,
    "evidence" TEXT,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArticleBillLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NewsArticle_publishedAt_idx" ON "NewsArticle"("publishedAt");

-- CreateIndex
CREATE INDEX "NewsArticle_firstSeenAt_idx" ON "NewsArticle"("firstSeenAt");

-- CreateIndex
CREATE INDEX "ArticleBillLink_chosenBillId_verdict_idx" ON "ArticleBillLink"("chosenBillId", "verdict");

-- CreateIndex
CREATE INDEX "ArticleBillLink_checkedAt_idx" ON "ArticleBillLink"("checkedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ArticleBillLink_url_billId_key" ON "ArticleBillLink"("url", "billId");

