-- CreateTable
CREATE TABLE "DashboardCard" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "query" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "lastSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DashboardCard_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DashboardCard_userId_position_idx" ON "DashboardCard"("userId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "DashboardCard_userId_kind_query_key" ON "DashboardCard"("userId", "kind", "query");

-- AddForeignKey
ALTER TABLE "DashboardCard" ADD CONSTRAINT "DashboardCard_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

