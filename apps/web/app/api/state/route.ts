import { NextResponse } from "next/server";
import { prisma } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function GET() {
  const user = await prisma.user.findUnique({ where: { id: USER_ID } });
  if (!user) {
    await prisma.user.create({ data: { id: USER_ID } });
  }

  const token = await prisma.googleToken.findUnique({ where: { userId: USER_ID } });
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });

  return NextResponse.json({
    connected: Boolean(token),
    root: root
      ? { folderId: root.folderId, name: root.name, description: root.description }
      : null,
  });
}
