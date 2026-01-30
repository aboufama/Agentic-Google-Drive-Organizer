-- AlterTable
ALTER TABLE "Job" ADD COLUMN     "content" TEXT;

-- CreateTable
CREATE TABLE "DriveFileCache" (
    "id" SERIAL NOT NULL,
    "driveRootId" INTEGER NOT NULL,
    "fileId" TEXT NOT NULL,
    "folderId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "mimeType" TEXT,
    "size" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DriveFileCache_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DriveFileCache_driveRootId_path_idx" ON "DriveFileCache"("driveRootId", "path");

-- CreateIndex
CREATE UNIQUE INDEX "DriveFileCache_driveRootId_fileId_key" ON "DriveFileCache"("driveRootId", "fileId");

-- AddForeignKey
ALTER TABLE "DriveFileCache" ADD CONSTRAINT "DriveFileCache_driveRootId_fkey" FOREIGN KEY ("driveRootId") REFERENCES "DriveRoot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
