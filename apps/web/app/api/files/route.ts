import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@drive-sort-agent/shared";

const USER_ID = 1;

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
    const { searchParams } = new URL(request.url);
    const folderId = searchParams.get("folderId");

    if (!folderId) {
        return NextResponse.json({ error: "folderId required" }, { status: 400 });
    }

    const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
    if (!root) {
        return NextResponse.json({ files: [] });
    }

    const files = await prisma.driveFileCache.findMany({
        where: { driveRootId: root.id, folderId },
        orderBy: { name: "asc" },
        take: 10, // Limit to first 10 files for tooltip
    });

    return NextResponse.json({
        files: files.map((f) => ({
            fileId: f.fileId,
            name: f.name,
            mimeType: f.mimeType,
        })),
    });
}
