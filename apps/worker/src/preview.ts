import sharp from "sharp";
import { promises as fs } from "fs";
import path from "path";

export async function createPixelatedPreview(inputPath: string, outputPath: string) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  const base = sharp(inputPath);
  const metadata = await base.metadata();
  const width = metadata.width || 0;
  const height = metadata.height || 0;

  if (!width || !height) {
    await base.resize(256, 256, { fit: "inside" }).png().toFile(outputPath);
    return;
  }

  const maxSize = 256;
  const scale = Math.min(1, maxSize / Math.max(width, height));
  const resizedWidth = Math.max(1, Math.round(width * scale));
  const resizedHeight = Math.max(1, Math.round(height * scale));

  const resized = base.resize(resizedWidth, resizedHeight, { fit: "inside" });
  const pixelated = resized
    .resize(32, 32, { fit: "inside" })
    .resize(resizedWidth, resizedHeight, { kernel: sharp.kernel.nearest });

  await pixelated.png().toFile(outputPath);
}

export async function createResizedPreview(inputPath: string, outputPath: string, maxWidth = 512) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  const base = sharp(inputPath);
  const metadata = await base.metadata();
  const width = metadata.width || 0;
  const height = metadata.height || 0;

  if (!width || !height) {
    await base.resize(maxWidth, maxWidth, { fit: "inside" }).png().toFile(outputPath);
    return;
  }

  const scale = Math.min(1, maxWidth / width);
  const resizedWidth = Math.max(1, Math.round(width * scale));
  const resizedHeight = Math.max(1, Math.round(height * scale));

  await base
    .resize(resizedWidth, resizedHeight, { fit: "inside" })
    .png()
    .toFile(outputPath);
}
