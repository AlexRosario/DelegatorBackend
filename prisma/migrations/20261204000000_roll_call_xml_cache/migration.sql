-- CreateTable
CREATE TABLE "RollCallXmlCache" (
    "url" TEXT NOT NULL,
    "xml" TEXT NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RollCallXmlCache_pkey" PRIMARY KEY ("url")
);
