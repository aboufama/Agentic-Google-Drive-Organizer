import { NextResponse } from "next/server";
import { prisma } from "@drive-sort-agent/shared";

export const runtime = "nodejs";

export async function POST(
  request: Request,
  { params }: { params: { id: string } }
) {
  const questionId = Number(params.id);
  const payload = await request.json();

  const question = await prisma.agentQuestion.findUnique({
    where: { id: questionId },
  });

  if (!question) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  await prisma.agentQuestion.update({
    where: { id: questionId },
    data: {
      status: "ANSWERED",
      answer: payload,
    },
  });

  await prisma.jobEvent.create({
    data: {
      jobId: question.jobId,
      type: "log",
      message: "User answered agent question",
      data: payload,
    },
  });

  return NextResponse.json({ ok: true });
}
