import { NextResponse } from "next/server";
import { prisma, getDriveClient } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function GET() {
  const user = await prisma.user.findUnique({ where: { id: USER_ID } });
  if (!user) {
    await prisma.user.create({ data: { id: USER_ID } });
  }

  const token = await prisma.googleToken.findUnique({ where: { userId: USER_ID } });
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });

  // Sync drive folder name from actual Drive API
  if (token && root) {
    try {
      const drive = await getDriveClient(USER_ID);
      const res = await drive.files.get({
        fileId: root.folderId,
        fields: "name",
        supportsAllDrives: true,
      });
      const driveName = res.data.name || null;
      if (driveName && driveName !== root.name) {
        await prisma.driveRoot.update({
          where: { userId: USER_ID },
          data: { name: driveName },
        });
        root.name = driveName;
      }
    } catch {
      // ignore — token expired or folder deleted, don't block state load
    }
  }

  return NextResponse.json({
    connected: Boolean(token),
    root: root
      ? { folderId: root.folderId, name: root.name, description: root.description }
      : null,
  });
}
