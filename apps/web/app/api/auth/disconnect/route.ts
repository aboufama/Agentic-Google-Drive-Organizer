import { NextResponse } from "next/server";
import { prisma } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function POST() {
  // Delete drive root (and its cached data) first due to FK constraints
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (root) {
    await prisma.sortingRule.deleteMany({ where: { driveRootId: root.id } });
    await prisma.agentInstruction.deleteMany({ where: { driveRootId: root.id } });
    await prisma.driveFileCache.deleteMany({ where: { driveRootId: root.id } });
    await prisma.folderCache.deleteMany({ where: { driveRootId: root.id } });
    await prisma.driveRoot.delete({ where: { userId: USER_ID } });
  }

  // Delete the Google token
  await prisma.googleToken.deleteMany({ where: { userId: USER_ID } });

  return NextResponse.json({ ok: true });
}
