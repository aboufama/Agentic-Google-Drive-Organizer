-- CreateTable
CREATE TABLE "AgentInstruction" (
    "id" SERIAL NOT NULL,
    "driveRootId" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),

    CONSTRAINT "AgentInstruction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentInstruction_driveRootId_appliedAt_idx" ON "AgentInstruction"("driveRootId", "appliedAt");

-- AddForeignKey
ALTER TABLE "AgentInstruction" ADD CONSTRAINT "AgentInstruction_driveRootId_fkey" FOREIGN KEY ("driveRootId") REFERENCES "DriveRoot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
