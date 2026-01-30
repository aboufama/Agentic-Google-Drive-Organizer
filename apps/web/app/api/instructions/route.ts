import { NextResponse } from "next/server";
import { driveQueue, prisma } from "@drive-sort-agent/shared";

const USER_ID = 1;

export const runtime = "nodejs";

export async function POST(request: Request) {
  const { content } = await request.json();
  const value = typeof content === "string" ? content.trim() : "";
  if (!value) {
    return NextResponse.json({ error: "content required" }, { status: 400 });
  }

  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!root) {
    return NextResponse.json({ error: "Root folder not set" }, { status: 400 });
  }

  const instruction = await prisma.agentInstruction.create({
    data: {
      driveRootId: root.id,
      content: value,
    },
  });

  const job = await prisma.job.create({
    data: {
      userId: USER_ID,
      kind: "INSTRUCTION",
      status: "PENDING",
      originalFilename: null,
      localPath: null,
    },
  });
  await driveQueue.add("sort", { jobId: job.id });
  return NextResponse.json({ ok: true, mode: "running", jobId: job.id, instructionId: instruction.id });
}
