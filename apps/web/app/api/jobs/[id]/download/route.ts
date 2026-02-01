import { NextResponse } from "next/server";
import { promises as fs } from "fs";
import { prisma } from "@drive-sort-agent/shared";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  { params }: { params: { id: string } }
) {
  const job = await prisma.job.findUnique({ where: { id: params.id } });
  if (!job || !job.localPath) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  try {
    const data = await fs.readFile(job.localPath);
    return new NextResponse(data, {
      headers: {
        "Content-Type": job.mimeType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${job.originalFilename || "download"}"`,
      },
    });
  } catch {
    return NextResponse.json({ error: "File not found on disk" }, { status: 404 });
  }
}
