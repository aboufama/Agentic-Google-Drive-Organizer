import { NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { prisma, quickMatchQueue, ensureLocalDirs, uploadsDir } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function POST(request: Request) {
  const form = await request.formData();
  const files = form.getAll("file").filter((item) => item instanceof File) as File[];
  if (files.length === 0) {
    return NextResponse.json({ error: "No file" }, { status: 400 });
  }

  const token = await prisma.googleToken.findUnique({ where: { userId: USER_ID } });
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!token || !root) {
    return NextResponse.json({ error: "Drive not connected or root missing" }, { status: 400 });
  }

  ensureLocalDirs();

  const jobIds: string[] = [];

  for (const file of files) {
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const ext = path.extname(file.name) || "";
    const filename = `${randomUUID()}${ext}`;
    const filePath = path.join(uploadsDir, filename);

    await fs.writeFile(filePath, buffer);

    const job = await prisma.job.create({
      data: {
        userId: USER_ID,
        kind: "UPLOAD",
        status: "PENDING",
        originalFilename: file.name,
        mimeType: file.type || undefined,
        size: file.size || undefined,
        localPath: filePath,
      },
    });

    await prisma.jobEvent.create({
      data: {
        jobId: job.id,
        type: "log",
        message: `Upload received: ${file.name}`,
      },
    });

    await quickMatchQueue.add("quick-sort", { jobId: job.id });
    jobIds.push(job.id);
  }

  return NextResponse.json({ jobId: jobIds[0], jobIds, count: jobIds.length });
}
