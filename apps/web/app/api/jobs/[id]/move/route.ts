import { NextResponse } from "next/server";
import { createReadStream } from "fs";
import { prisma, getDriveClient } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function POST(
  request: Request,
  { params }: { params: { id: string } }
) {
  const { folderId, folderPath } = await request.json();
  if (!folderId || !folderPath) {
    return NextResponse.json({ error: "folderId and folderPath required" }, { status: 400 });
  }

  const job = await prisma.job.findUnique({ where: { id: params.id } });
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  if (job.status === "FAILED") {
    return NextResponse.json({ error: "Job failed" }, { status: 400 });
  }

  const drive = await getDriveClient(USER_ID);
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!root) {
    return NextResponse.json({ error: "No drive root" }, { status: 400 });
  }

  try {
    let driveFileId: string;

    if (job.status === "COMPLETED" && job.driveFileId) {
      // Already on Drive — move it to the new folder
      const file = await drive.files.get({
        fileId: job.driveFileId,
        fields: "parents",
        supportsAllDrives: true,
      });
      const previousParents = (file.data.parents || []).join(",");

      await drive.files.update({
        fileId: job.driveFileId,
        addParents: folderId,
        removeParents: previousParents,
        supportsAllDrives: true,
      });

      driveFileId = job.driveFileId;
    } else {
      // Not yet on Drive — upload from local disk
      if (!job.localPath) {
        return NextResponse.json({ error: "No local file" }, { status: 404 });
      }

      const response = await drive.files.create({
        requestBody: {
          name: job.originalFilename,
          parents: [folderId],
        },
        media: {
          mimeType: job.mimeType || undefined,
          body: createReadStream(job.localPath),
        },
        fields: "id",
        supportsAllDrives: true,
      });

      driveFileId = response.data.id!;
      if (!driveFileId) {
        return NextResponse.json({ error: "Drive upload failed" }, { status: 500 });
      }
    }

    // Update job
    await prisma.job.update({
      where: { id: params.id },
      data: {
        status: "COMPLETED",
        destFolderId: folderId,
        destPath: folderPath,
        driveFileId,
      },
    });

    // Create completion event so SSE stream picks it up
    await prisma.jobEvent.create({
      data: {
        jobId: params.id,
        type: "complete",
        message: "Manually placed by user",
        data: { destPath: folderPath, destFolderId: folderId, driveFileId },
      },
    });

    // Upsert sorting rule so similar files auto-sort next time
    const ext = job.originalFilename?.match(/\.[^.]+$/)?.[0] || "";
    const pattern = ext.toLowerCase();
    if (pattern) {
      await prisma.sortingRule.upsert({
        where: { driveRootId_pattern: { driveRootId: root.id, pattern } },
        update: {
          destination: folderPath,
          hitCount: { increment: 1 },
          confidence: 0.7,
        },
        create: {
          driveRootId: root.id,
          pattern,
          destination: folderPath,
          confidence: 0.7,
          hitCount: 1,
        },
      });
    }

    return NextResponse.json({ ok: true, driveFileId });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
