import { promises as fs } from "fs";
import path from "path";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";
import Tesseract from "tesseract.js";
import pdfParse from "pdf-parse";

export async function renderPdfFirstPageToPng(pdfPath: string, outputPath: string) {
  const data = await fs.readFile(pdfPath);
  const loadingTask = pdfjsLib.getDocument({ data, disableWorker: true });
  const pdf = await loadingTask.promise;
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 2 });
  const canvas = createCanvas(viewport.width, viewport.height);
  const context = canvas.getContext("2d");

  await page.render({
    canvasContext: context as unknown as CanvasRenderingContext2D,
    viewport,
  }).promise;

  const buffer = canvas.toBuffer("image/png");
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, buffer);
}

export async function ocrImage(imagePath: string): Promise<string> {
  try {
    const result = await Tesseract.recognize(imagePath, "eng");
    return result?.data?.text || "";
  } catch {
    return "";
  }
}

export async function extractPdfText(pdfPath: string): Promise<string> {
  try {
    const data = await fs.readFile(pdfPath);
    const parsed = await pdfParse(data);
    return parsed.text || "";
  } catch {
    return "";
  }
}
