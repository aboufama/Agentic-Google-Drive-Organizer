import { NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { prisma, quickMatchQueue, ensureLocalDirs, uploadsDir } from "@drive-sort-agent/shared";

const USER_ID = 1;
export const runtime = "nodejs";

export async function POST(request: Request) {
  const form = await request.formData();
  const audio = form.get("audio");
  if (!audio || !(audio instanceof File)) {
    return NextResponse.json({ error: "No audio" }, { status: 400 });
  }

  const token = await prisma.googleToken.findUnique({ where: { userId: USER_ID } });
  const root = await prisma.driveRoot.findUnique({ where: { userId: USER_ID } });
  if (!token || !root) {
    return NextResponse.json({ error: "Drive not connected or root missing" }, { status: 400 });
  }

  // 1. Transcribe via OpenAI Whisper
  const whisperForm = new FormData();
  const audioBuffer = Buffer.from(await audio.arrayBuffer());
  const audioBlob = new Blob([audioBuffer], { type: "audio/webm" });
  whisperForm.append("file", audioBlob, "recording.webm");
  whisperForm.append("model", "whisper-1");
  whisperForm.append("response_format", "text");

  const transcriptRes = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: whisperForm,
  });

  if (!transcriptRes.ok) {
    const err = await transcriptRes.text();
    return NextResponse.json({ error: "Whisper failed", detail: err }, { status: 500 });
  }

  const transcript = await transcriptRes.text();

  // 2. Generate meeting notes + title via LLM
  const baseUrl = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  const notesRes = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: [
            "You are a meeting notes assistant. Given a raw transcript, produce structured meeting notes.",
            "Respond with JSON only: {\"title\": \"Short Title (3-6 words)\", \"notes\": \"...\"}",
            "",
            "The notes should include:",
            "- A brief summary (2-3 sentences)",
            "- Key discussion points as bullet points",
            "- Action items if any were mentioned",
            "- Decisions made if any",
            "",
            "Use plain text (no markdown). Keep it concise and professional.",
            "If the transcript is very short or unclear, do your best with what's available.",
          ].join("\n"),
        },
        { role: "user", content: transcript },
      ],
      max_tokens: 1500,
    }),
  });

  let title = "Meeting Notes";
  let notes = transcript;
  if (notesRes.ok) {
    const notesData = await notesRes.json();
    const raw = notesData.choices?.[0]?.message?.content || "";
    try {
      const parsed = JSON.parse(raw);
      title = (parsed.title || "Meeting Notes").trim().replace(/[^\w\s-]/g, "") || "Meeting Notes";
      notes = parsed.notes || transcript;
    } catch {
      // fallback: use raw response as notes, generate simple title
      notes = raw || transcript;
    }
  }

  // 3. Generate PDF
  const PDFDocument = (await import("pdfkit")).default;
  const doc = new PDFDocument({ margin: 50 });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));

  doc.fontSize(18).text(title, { align: "center" });
  doc.moveDown(0.5);
  doc.fontSize(10).fillColor("#666").text(new Date().toLocaleString(), { align: "center" });
  doc.moveDown(1);
  doc.fontSize(12).fillColor("#000").text("Meeting Notes", { underline: true });
  doc.moveDown(0.5);
  doc.fontSize(11).fillColor("#000").text(notes, { align: "left", lineGap: 4 });
  doc.moveDown(1.5);
  doc.fontSize(9).fillColor("#999").text("Raw Transcript", { underline: true });
  doc.moveDown(0.3);
  doc.fontSize(9).fillColor("#999").text(transcript, { align: "left", lineGap: 3 });
  doc.end();

  await new Promise<void>((resolve) => doc.on("end", resolve));
  const pdfBuffer = Buffer.concat(chunks);

  // 4. Save PDF and create job
  ensureLocalDirs();
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const slug = title.replace(/[^\w\s-]/g, "").replace(/\s+/g, "-").toLowerCase();
  const filename = `${slug}-meeting-notes-${today}.pdf`;
  const localFilename = `${randomUUID()}.pdf`;
  const filePath = path.join(uploadsDir, localFilename);
  await fs.writeFile(filePath, pdfBuffer);

  const job = await prisma.job.create({
    data: {
      userId: USER_ID,
      kind: "UPLOAD",
      status: "PENDING",
      originalFilename: filename,
      mimeType: "application/pdf",
      size: pdfBuffer.length,
      localPath: filePath,
      content: notes.slice(0, 2000),
    },
  });

  await prisma.jobEvent.create({
    data: { jobId: job.id, type: "log", message: `Meeting recorded: ${filename}` },
  });

  await quickMatchQueue.add("quick-sort", { jobId: job.id });

  return NextResponse.json({ jobId: job.id, title: filename });
}
