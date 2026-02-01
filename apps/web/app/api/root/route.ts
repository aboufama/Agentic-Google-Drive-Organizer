import { NextResponse } from "next/server";
import { prisma, getDriveClient } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function POST(request: Request) {
  const { folderId, name, description } = await request.json();
  if (!folderId || typeof folderId !== "string") {
    return NextResponse.json({ error: "folderId required" }, { status: 400 });
  }

  const drive = await getDriveClient(USER_ID);

  let driveFolderName: string | null = null;
  try {
    const response = await drive.files.get({
      fileId: folderId,
      fields: "id, name, mimeType",
      supportsAllDrives: true,
    });
    if (response.data.mimeType !== "application/vnd.google-apps.folder") {
      return NextResponse.json({ error: "Not a folder" }, { status: 400 });
    }
    driveFolderName = response.data.name || null;
  } catch (error) {
    return NextResponse.json({ error: "Unable to access folder" }, { status: 400 });
  }

  // Use the actual Drive folder name, fall back to user-provided name
  const resolvedName = name || driveFolderName || null;

  const existing = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (existing) {
    await prisma.driveRoot.update({
      where: { userId: USER_ID },
      data: {
        folderId,
        name: resolvedName,
        description: description || null,
      },
    });
  } else {
    await prisma.driveRoot.create({
      data: {
        userId: USER_ID,
        folderId,
        name: resolvedName,
        description: description || null,
      },
    });
  }

  return NextResponse.json({ ok: true });
}

export async function DELETE() {
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (root) {
    await prisma.sortingRule.deleteMany({ where: { driveRootId: root.id } });
    await prisma.agentInstruction.deleteMany({ where: { driveRootId: root.id } });
    await prisma.driveFileCache.deleteMany({ where: { driveRootId: root.id } });
    await prisma.folderCache.deleteMany({ where: { driveRootId: root.id } });
    await prisma.driveRoot.delete({ where: { userId: USER_ID } });
  }
  return NextResponse.json({ ok: true });
}
