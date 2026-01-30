import { prisma } from "@drive-sort-agent/shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: { id: string } }) {
  const jobId = params.id;
  const { searchParams } = new URL(request.url);
  let lastEventId = Number(searchParams.get("since") || 0);

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, data: unknown, id?: number) => {
        if (id) {
          controller.enqueue(encoder.encode(`id: ${id}\n`));
        }
        controller.enqueue(encoder.encode(`event: ${event}\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };

      const poll = async () => {
        const events = await prisma.jobEvent.findMany({
          where: {
            jobId,
            id: { gt: lastEventId },
          },
          orderBy: { id: "asc" },
        });

        for (const event of events) {
          lastEventId = event.id;
          send(
            event.type,
            {
              id: event.id,
              type: event.type,
              message: event.message,
              data: event.data,
              createdAt: event.createdAt,
            },
            event.id
          );
        }
      };

      const interval = setInterval(() => {
        poll().catch(() => undefined);
      }, 1000);

      poll().catch(() => undefined);

      request.signal.addEventListener("abort", () => {
        clearInterval(interval);
        controller.close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
