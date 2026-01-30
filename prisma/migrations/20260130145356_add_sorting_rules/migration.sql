-- CreateTable
CREATE TABLE "SortingRule" (
    "id" SERIAL NOT NULL,
    "driveRootId" INTEGER NOT NULL,
    "pattern" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "hitCount" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SortingRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SortingRule_driveRootId_confidence_idx" ON "SortingRule"("driveRootId", "confidence");

-- CreateIndex
CREATE UNIQUE INDEX "SortingRule_driveRootId_pattern_key" ON "SortingRule"("driveRootId", "pattern");

-- AddForeignKey
ALTER TABLE "SortingRule" ADD CONSTRAINT "SortingRule_driveRootId_fkey" FOREIGN KEY ("driveRootId") REFERENCES "DriveRoot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
