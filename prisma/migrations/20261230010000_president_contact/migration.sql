-- CreateTable
CREATE TABLE "PresidentContact" (
    "userId" INTEGER NOT NULL,
    "billId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PresidentContact_pkey" PRIMARY KEY ("userId","billId")
);

-- AddForeignKey
ALTER TABLE "PresidentContact" ADD CONSTRAINT "PresidentContact_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresidentContact" ADD CONSTRAINT "PresidentContact_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;

