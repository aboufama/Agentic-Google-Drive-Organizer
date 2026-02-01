import "dotenv/config";
import path from "path";
import { promises as fs } from "fs";
import { Worker } from "bullmq";
import mime from "mime-types";
import type { drive_v3 } from "googleapis";
import {
  driveQueue,
  ensureLocalDirs,
  formatYear,
  getDriveClient,
  prisma,
  queueConnection,
  previewsDir,
} from "@drive-sort-agent/shared";
import { createPixelatedPreview, createResizedPreview } from "./preview";
import { extractPdfText, ocrImage, renderPdfFirstPageToPng } from "./ocr";
import { ensureFolderPath, findFolderById, refreshFolderCache, uploadFileToDrive } from "./drive";

const TIMEOUT_MINUTES = Number(process.env.TIMEOUT_MINUTES || 3);
const BATCH_LIMIT = Number(process.env.BATCH_LIMIT || 10);
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const FOLDER_MIME = "application/vnd.google-apps.folder";

interface ToolCallItem {
  type: string;
  id?: string;
  call_id?: string;
  name: string;
  arguments?: string | Record<string, unknown>;
}

interface ToolResult {
  output: string;
  done?: boolean;
}

interface AgentContext {
  job: {
    id: string;
    userId: number;
    kind: "UPLOAD" | "INSTRUCTION";
    originalFilename: string;
    content: string | null;
    mimeType: string | null;
    localPath: string | null;
    size?: number | null;
  };
  pendingUploads: Array<{
    id: string;
    filename: string;
    mimeType: string | null;
    size: number | null;
  }>;
  drive: drive_v3.Drive;
  driveRoot: {
    id: number;
    folderId: string;
    name: string | null;
    description: string | null;
  };
  now: Date;
  instructionContext: string;
  treeSnapshot: string;
  recentDecisions: string;
  sortingRules: string;
  structuredMetadata: string;
}

async function logEvent(jobId: string, type: string, message: string, data?: Record<string, unknown>) {
  await prisma.jobEvent.create({
    data: {
      jobId,
      type,
      message,
      data: data ?? undefined,
    },
  });
}

async function updateStatus(jobId: string, status: "PROCESSING" | "AWAITING_CONFIRMATION" | "COMPLETED" | "FAILED") {
  await prisma.job.update({
    where: { id: jobId },
    data: { status },
  });
  await logEvent(jobId, "status", `Status -> ${status}`, { status });
}

async function buildRecentDecisions(userId: number, limit = 15): Promise<string> {
  const recentJobs = await prisma.job.findMany({
    where: {
      userId,
      status: "COMPLETED",
      kind: "UPLOAD",
      destPath: { not: null },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
    select: {
      originalFilename: true,
      mimeType: true,
      content: true,
      destPath: true,
    },
  });
  if (recentJobs.length === 0) return "";
  const lines = recentJobs.map((j) => {
    const content = j.content && j.content !== j.originalFilename
      ? ` (content: ${j.content.slice(0, 80)})`
      : "";
    return `  "${j.originalFilename}"${content} → ${j.destPath}`;
  });
  return [
    "Recent sorting decisions (follow these patterns for consistency):",
    ...lines,
  ].join("\n");
}

async function findSmartFallback(driveRootId: number, mimeType: string | null): Promise<string | null> {
  const recentSimilar = await prisma.job.findMany({
    where: {
      status: "COMPLETED",
      kind: "UPLOAD",
      destPath: { not: null },
      ...(mimeType ? { mimeType: { contains: mimeType.split("/")[0] } } : {}),
    },
    orderBy: { updatedAt: "desc" },
    take: 10,
    select: { destPath: true },
  });
  if (recentSimilar.length === 0) return null;
  const counts = new Map<string, number>();
  for (const j of recentSimilar) {
    if (j.destPath) counts.set(j.destPath, (counts.get(j.destPath) || 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [path, count] of counts) {
    if (count > bestCount) {
      best = path;
      bestCount = count;
    }
  }
  return best;
}

async function upsertSortingRule(
  driveRootId: number,
  filename: string,
  mimeType: string | null,
  content: string | null,
  destPath: string
) {
  const ext = filename.includes(".") ? filename.split(".").pop()?.toLowerCase() || "" : "";
  const mimeBase = mimeType?.split("/")[0] || "unknown";

  const contentWords = (content || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 3)
    .slice(0, 3)
    .sort()
    .join(",");

  const pattern = `${mimeBase}:${ext}:${contentWords}`.slice(0, 200);

  try {
    await prisma.sortingRule.upsert({
      where: { driveRootId_pattern: { driveRootId, pattern } },
      update: {
        destination: destPath,
        hitCount: { increment: 1 },
        confidence: { increment: 0.05 },
      },
      create: {
        driveRootId,
        pattern,
        destination: destPath,
        confidence: 0.5,
        hitCount: 1,
      },
    });
  } catch {
    // Non-critical, ignore errors
  }
}

async function listFilesInFolder(
  drive: drive_v3.Drive,
  driveRootId: number,
  folderId: string,
  folderPath: string
) {
  const files: Array<{ id: string; name: string; content: string }> = [];
  let pageToken: string | undefined;
  do {
    const response = await drive.files.list({
      q: `'${folderId}' in parents and trashed=false`,
      fields: "nextPageToken, files(id, name, mimeType, size)",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: "allDrives",
      spaces: "drive",
      pageSize: 200,
      pageToken,
    });
    for (const file of response.data.files || []) {
      if (!file.id || !file.name) continue;
      if (file.mimeType === FOLDER_MIME) continue;
      const filePath = folderPath === "/" ? `/${file.name}` : `${folderPath}/${file.name}`;
      const existing = await prisma.driveFileCache.findUnique({
        where: { driveRootId_fileId: { driveRootId, fileId: file.id } },
      });
      const content = existing?.content || file.name;
      await prisma.driveFileCache.upsert({
        where: { driveRootId_fileId: { driveRootId, fileId: file.id } },
        update: {
          folderId,
          name: file.name,
          path: filePath,
          mimeType: file.mimeType || undefined,
          size: file.size ? Number(file.size) : undefined,
          content,
        },
        create: {
          driveRootId,
          fileId: file.id,
          folderId,
          name: file.name,
          path: filePath,
          content,
          mimeType: file.mimeType || undefined,
          size: file.size ? Number(file.size) : undefined,
        },
      });
      files.push({ id: file.id, name: file.name, content });
    }
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);
  return files;
}

async function buildTreeSnapshot(driveRootId: number) {
  const folders = await prisma.folderCache.findMany({
    where: { driveRootId },
    orderBy: { path: "asc" },
  });

  if (folders.length === 0) return "(empty workspace)";

  // Compact: just folder paths, no files, no IDs
  // Agent should use search_files, list_files, get_folder_summary to drill down
  const paths = folders
    .map((f) => f.path)
    .slice(0, 500);

  return [
    `Folder structure (${folders.length} folders — use search_files, list_files, get_folder_summary to explore contents):`,
    ...paths,
  ].join("\n");
}

function isPdf(mimeType: string | null | undefined, filePath: string): boolean {
  if (mimeType?.includes("pdf")) return true;
  return path.extname(filePath).toLowerCase() === ".pdf";
}

function isImage(mimeType: string | null | undefined, filePath: string): boolean {
  if (mimeType?.startsWith("image/")) return true;
  return [".png", ".jpg", ".jpeg"].includes(path.extname(filePath).toLowerCase());
}

function normalizePath(input?: string): string | null {
  if (!input) return null;
  let value = input.trim();
  if (!value) return null;
  if (!value.startsWith("/")) {
    value = `/${value}`;
  }
  if (value.includes("..")) return null;
  value = value.replace(/\/+/g, "/");
  return value;
}

function truncateList(items: string[], max = 8) {
  if (items.length <= max) return items;
  return [...items.slice(0, max), `...and ${items.length - max} more`];
}

function summarizeText(input: string, max = 2000) {
  const trimmed = input.replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max);
}

async function describeImageWithModel(prompt: string, base64Png: string) {
  if (!process.env.OPENAI_API_KEY) return "";
  const input = [
    {
      role: "user",
      content: [
        { type: "input_text", text: prompt },
        { type: "input_image", image_url: `data:image/png;base64,${base64Png}` },
      ],
    },
  ];
  try {
    const response = await callResponses(input, []);
    return getOutputText(response).trim();
  } catch {
    return "";
  }
}

async function extractStructuredMetadata(
  filename: string,
  content: string,
  mimeType: string | null
): Promise<string> {
  if (!process.env.OPENAI_API_KEY) return "";

  const prompt = [
    "Extract structured metadata from this document. Return a JSON object with these fields:",
    '- document_type: (e.g. "invoice", "receipt", "contract", "photo", "report", "letter", "form", "spreadsheet", "other")',
    "- entities: array of named entities (companies, people, organizations)",
    "- dates: array of dates found (ISO format or original format)",
    "- amounts: array of monetary amounts found (as strings with currency)",
    "- keywords: 3-5 keywords describing the content",
    "- summary: 1-sentence summary of what this document is",
    "",
    `Filename: ${filename}`,
    `MIME type: ${mimeType || "unknown"}`,
    "Content:",
    content.slice(0, 3000),
  ].join("\n");

  try {
    const response = await callResponses(
      [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
      [],
      1024
    );
    const text = getOutputText(response).trim();
    try {
      const parsed = JSON.parse(text);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return text;
    }
  } catch {
    return "";
  }
}

async function quickClassify(
  filename: string,
  mimeType: string | null,
  content: string | null,
  folderPaths: string[],
  sortingRules: string
): Promise<{ path: string; confidence: number } | null> {
  if (!process.env.OPENAI_API_KEY) return null;
  if (folderPaths.length === 0) return null;

  const prompt = [
    "You are a quick file sorter. Given a filename, its type, and a list of existing folders,",
    "pick the BEST existing folder for this file.",
    "",
    "Respond ONLY with JSON:",
    '{"path": "/exact/folder/path", "confidence": 0.0-1.0}',
    "",
    "confidence = how sure you are that this file belongs in that specific folder.",
    "Use the learned patterns below as strong hints — if a pattern matches, confidence should be high (≥0.8).",
    "If no folder is an obvious fit, return confidence < 0.5.",
    "",
    `File: ${filename}`,
    `Type: ${mimeType || "unknown"}`,
    ...(content ? [`Content hint: ${content.slice(0, 200)}`] : []),
    "",
    "Existing folders:",
    ...folderPaths.slice(0, 100),
  ];

  if (sortingRules) {
    prompt.push(
      "",
      "Learned patterns (previous sorts — use these as strong signals):",
      sortingRules
    );
  }

  try {
    const response = await callResponses(
      [{ role: "user", content: [{ type: "input_text", text: prompt.join("\n") }] }],
      [],
      256
    );
    const text = getOutputText(response).trim();
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]);
    if (!parsed.path || typeof parsed.confidence !== "number") return null;
    if (parsed.confidence < 0.75) return null;
    if (!folderPaths.includes(parsed.path)) return null;
    return { path: parsed.path, confidence: parsed.confidence };
  } catch {
    return null;
  }
}

async function tryQuickMatch(jobId: string): Promise<boolean> {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job || job.status !== "PENDING" || job.kind !== "UPLOAD") return false;

  // Log immediately so the UI shows "quick matching" right away
  await logEvent(jobId, "log", "Quick-matching");

  const driveRoot = await prisma.driveRoot.findUnique({ where: { userId: job.userId } });
  if (!driveRoot) return false;

  const allFolderPaths = (await prisma.folderCache.findMany({
    where: { driveRootId: driveRoot.id },
    select: { path: true },
  })).map((f) => f.path);

  if (allFolderPaths.length === 0) return false;

  const topRules = await prisma.sortingRule.findMany({
    where: { driveRootId: driveRoot.id },
    orderBy: [{ confidence: "desc" }, { hitCount: "desc" }],
    take: 20,
  });
  const rulesText = topRules.length > 0
    ? topRules.map((r) => `"${r.pattern}" → ${r.destination} (confidence: ${r.confidence.toFixed(2)}, hits: ${r.hitCount})`).join("\n")
    : "";

  const result = await quickClassify(
    job.originalFilename || "",
    job.mimeType,
    job.content || null, // use pre-populated content if available (e.g. meeting notes)
    allFolderPaths,
    rulesText
  );

  if (!result) return false;

  // Match found — move the file
  await updateStatus(jobId, "PROCESSING");
  await logEvent(jobId, "log", `Quick match → ${result.path}`);

  const drive = await getDriveClient(job.userId);
  const ensured = await ensureFolderPath(drive, driveRoot.id, driveRoot.folderId, result.path);

  const ctx: AgentContext = {
    job: {
      id: job.id,
      userId: job.userId,
      kind: job.kind as "UPLOAD",
      originalFilename: job.originalFilename || "",
      content: job.content,
      mimeType: job.mimeType,
      localPath: job.localPath,
      size: job.size,
    },
    pendingUploads: [],
    drive,
    driveRoot: {
      id: driveRoot.id,
      folderId: driveRoot.folderId,
      name: driveRoot.name,
      description: driveRoot.description,
    },
    now: new Date(),
    instructionContext: "",
    recentDecisions: "",
    sortingRules: rulesText,
    treeSnapshot: "",
    structuredMetadata: "",
  };

  await finalizeMove(ctx, ensured.folderId, ensured.path, "Quick match");
  await cleanupLocalFiles(jobId, job.localPath);
  return true;
}

async function waitForAnswer(questionId: number, timeoutMs: number, fallback: Record<string, string>) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const question = await prisma.agentQuestion.findUnique({ where: { id: questionId } });
    if (question?.status === "ANSWERED" && question.answer) {
      return { answer: question.answer as Record<string, string>, status: "ANSWERED" };
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }

  await prisma.agentQuestion.update({
    where: { id: questionId },
    data: {
      status: "AUTO_RESOLVED",
      answer: fallback,
    },
  });
  return { answer: fallback, status: "AUTO_RESOLVED" };
}

function buildSystemPrompt(
  rootName: string | null,
  rootDescription: string | null,
  instructions: string,
  kind: "UPLOAD" | "INSTRUCTION",
  recentDecisions: string,
  sortingRules: string
) {
  const sections: string[] = [];

  if (kind === "UPLOAD") {
    sections.push([
      `File sorter for "${rootName || "Drive"}" workspace.${rootDescription ? ` (${rootDescription.trim()})` : ""}`,
      "",
      "SORT into existing folders. Be fast and decisive.",
      "1. Think briefly → pick the best existing folder → move_current_file. Done.",
      "2. Follow sorting rules and recent decisions for consistency.",
      "3. If multiple uploads fit the same folder, use move_pending_uploads.",
      "4. NEVER create folders unless nothing remotely fits.",
      "5. NEVER ask the user unless completely stuck.",
    ].join("\n"));
  } else {
    sections.push("You are a Google Drive assistant that executes user commands. The user has given you a direct instruction — follow it.");

    sections.push([
      "## Your Workspace",
      `Name: ${rootName || "(unnamed)"}`,
      `Description: ${rootDescription?.trim() || "(no description)"}`,
    ].join("\n"));

    sections.push("## Rules\n" + [
      "1. ALWAYS think first to plan your approach.",
      "2. DO what the user asks. If they say delete, delete. If they say create, create. If they say reorganize, reorganize.",
      "3. Use list_files and read_file_content to understand folder contents before acting.",
      "4. Use batch_move_files for bulk moves.",
      "5. Use rename_folder for renames (don't create + move).",
      "6. Use merge_folders to combine two folders into one.",
      "7. Use create_folder_structure to create multiple folders at once.",
      "8. NEVER touch anything outside the root folder.",
      "9. Deletion requires user confirmation (handled automatically).",
      "10. If the instruction is ambiguous, use ask_user to clarify. Keep questions short with clear option buttons.",
    ].join("\n"));
  }

  if (sortingRules) {
    sections.push("## Learned Sorting Patterns\nThese patterns were learned from past decisions. Use them for consistency:\n" + sortingRules);
  }

  if (recentDecisions) {
    sections.push("## Recent Sorting History\n" + recentDecisions);
  }

  if (instructions) {
    sections.push("## User Instructions\n" + instructions);
  }

  return sections.join("\n\n");
}

function buildUserContent(args: {
  step: string;
  filename: string;
  content?: string | null;
  mimeType?: string | null;
  size?: number | null;
  rootName?: string | null;
  rootId: string;
  ocrText?: string;
  treeSnapshot?: string;
  structuredMetadata?: string;
  pendingUploads?: Array<{ id: string; filename: string; mimeType: string | null; size: number | null }>;
}): Array<{ type: string; text?: string; image_url?: string }> {
  const details = [
    `Step: ${args.step}`,
    `Filename: ${args.filename}`,
    `MIME: ${args.mimeType || "unknown"}`,
    `Size: ${args.size || 0} bytes`,
    `Content: ${args.content ? summarizeText(args.content, 400) : "(unknown)"}`,
    `Root folder name: ${args.rootName || "(unknown)"}`,
    `Root folder id: ${args.rootId}`,
    "You may create any folders/subfolders under the root.",
  ];
  if (args.structuredMetadata) {
    details.push("Structured metadata:", args.structuredMetadata);
  }
  if (args.ocrText) {
    details.push("OCR/Text:", args.ocrText.slice(0, 2000));
  }
  if (args.treeSnapshot) {
    details.push("Drive folder structure:", args.treeSnapshot);
  }
  if (args.pendingUploads && args.pendingUploads.length > 0) {
    const lines = args.pendingUploads.map(
      (item) =>
        `- ${item.filename} (id:${item.id}, mime:${item.mimeType || "unknown"}, size:${item.size ?? 0})`
    );
    details.push("Other pending uploads you may batch:", ...lines);
  }
  return [{ type: "input_text", text: details.join("\n") }];
}

const UPLOAD_TOOLS = new Set([
  "think", "move_current_file", "move_pending_uploads", "suggest_destination",
  "list_folders", "search_folders", "add_folder", "ask_user",
]);

function getTools(kind?: string) {
  const all = [
    {
      type: "function",
      name: "think",
      description:
        "Use this tool to reason step-by-step before taking action. Always think before moving, creating, or deleting. Write out your analysis of the file, candidate folders, confidence level, and decision.",
      parameters: {
        type: "object",
        properties: {
          reasoning: {
            type: "string",
            description: "Your step-by-step reasoning about what to do and why",
          },
        },
        required: ["reasoning"],
      },
    },
    {
      type: "function",
      name: "list_folders",
      description: "List cached folders under the root (paths + IDs).",
      parameters: {
        type: "object",
        properties: {
          prefix: { type: "string", description: "Optional path prefix filter" },
          limit: { type: "number", description: "Max number of folders" },
        },
      },
    },
    {
      type: "function",
      name: "search_folders",
      description: "Search cached folder paths by substring.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Substring to search for" },
          limit: { type: "number", description: "Max number of folders" },
        },
        required: ["query"],
      },
    },
    {
      type: "function",
      name: "add_folder",
      description: "Create a folder path under root. Use a leading slash path.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Folder path, e.g. /Clients/Acme" },
        },
        required: ["path"],
      },
    },
    {
      type: "function",
      name: "move_current_file",
      description:
        "Move the current uploaded file (this job) into a destination folder. Provide destPath or destFolderId.",
      parameters: {
        type: "object",
        properties: {
          destPath: { type: "string", description: "Destination folder path under root" },
          destFolderId: { type: "string", description: "Destination folder ID under root" },
          rationale: { type: "string" },
        },
      },
    },
    {
      type: "function",
      name: "move_pending_uploads",
      description:
        "Move the current upload plus any listed pending uploads into the same destination folder under root.",
      parameters: {
        type: "object",
        properties: {
          jobIds: {
            type: "array",
            items: { type: "string" },
            description: "Other pending upload job IDs to include",
          },
          destPath: { type: "string", description: "Destination folder path under root" },
          destFolderId: { type: "string", description: "Destination folder ID under root" },
          rationale: { type: "string" },
        },
      },
    },
    {
      type: "function",
      name: "move_drive_file",
      description:
        "Move an existing Drive file by fileId into a destination folder under root.",
      parameters: {
        type: "object",
        properties: {
          fileId: { type: "string" },
          destPath: { type: "string" },
          destFolderId: { type: "string" },
          rationale: { type: "string" },
        },
        required: ["fileId"],
      },
    },
    {
      type: "function",
      name: "move_folder",
      description: "Move an existing folder under root into another folder under root.",
      parameters: {
        type: "object",
        properties: {
          folderId: { type: "string" },
          path: { type: "string" },
          destPath: { type: "string" },
          destFolderId: { type: "string" },
          rationale: { type: "string" },
        },
      },
    },
    {
      type: "function",
      name: "ask_user",
      description: "Ask the user a question. Keep title short (max 10 words). Reasoning should be 1 concise sentence. ALWAYS provide choices with clear, short labels (2-4 words each) so the user can tap a button instead of typing.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short question (max 10 words)" },
          reasoning: { type: "string", description: "One concise sentence of context" },
          choices: {
            type: "array",
            description: "2-5 button options for the user. Each should have a short label.",
            items: {
              type: "object",
              properties: {
                type: { type: "string", description: "One of: suggested, confirm, cancel, misc, pickExisting, custom" },
                label: { type: "string", description: "Short button text (2-4 words)" },
                path: { type: "string" },
                folderId: { type: "string" },
              },
              required: ["type", "label"],
            },
          },
          fallbackPath: { type: "string" },
        },
        required: ["title", "reasoning"],
      },
    },
    {
      type: "function",
      name: "delete_folders",
      description:
        "Delete one or more folders under root (requires user confirmation). Pass multiple paths or IDs to delete in bulk.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Folder path under root" },
          folderId: { type: "string", description: "Folder ID under root" },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Multiple folder paths under root",
          },
          folderIds: {
            type: "array",
            items: { type: "string" },
            description: "Multiple folder IDs under root",
          },
        },
      },
    },
    {
      type: "function",
      name: "delete_file",
      description:
        "Delete one or more files by Drive fileId (requires user confirmation). Provide fileId or fileIds.",
      parameters: {
        type: "object",
        properties: {
          fileId: { type: "string" },
          fileIds: { type: "array", items: { type: "string" } },
          name: { type: "string" },
        },
      },
    },
    {
      type: "function",
      name: "read_file_content",
      description:
        "Read the cached content summary of an existing Drive file. Useful for understanding what a file contains before deciding where to move it.",
      parameters: {
        type: "object",
        properties: {
          fileId: { type: "string", description: "Drive file ID" },
        },
        required: ["fileId"],
      },
    },
    {
      type: "function",
      name: "rename_file",
      description: "Rename an existing Drive file under root.",
      parameters: {
        type: "object",
        properties: {
          fileId: { type: "string", description: "Drive file ID" },
          newName: { type: "string", description: "New filename (including extension)" },
        },
        required: ["fileId", "newName"],
      },
    },
    {
      type: "function",
      name: "rename_folder",
      description: "Rename an existing folder under root. Will also update cached paths.",
      parameters: {
        type: "object",
        properties: {
          folderId: { type: "string", description: "Folder ID to rename" },
          newName: { type: "string", description: "New name for the folder" },
        },
        required: ["folderId", "newName"],
      },
    },
    {
      type: "function",
      name: "batch_move_files",
      description:
        "Move multiple existing Drive files (by fileId) into the same destination folder under root. For bulk reorganization.",
      parameters: {
        type: "object",
        properties: {
          fileIds: {
            type: "array",
            items: { type: "string" },
            description: "Array of Drive file IDs to move",
          },
          destPath: { type: "string", description: "Destination folder path under root" },
          destFolderId: { type: "string", description: "Destination folder ID under root" },
          rationale: { type: "string" },
        },
        required: ["fileIds"],
      },
    },
    {
      type: "function",
      name: "list_files",
      description:
        "List files in a folder with their cached content summaries. Use to understand what a folder contains before reorganizing.",
      parameters: {
        type: "object",
        properties: {
          folderId: { type: "string", description: "Folder ID to list files from" },
          path: { type: "string", description: "Folder path to list files from" },
          limit: { type: "number", description: "Max files to return (default 50)" },
        },
      },
    },
    {
      type: "function",
      name: "create_folder_structure",
      description:
        "Create multiple folders at once. Provide an array of paths to create under root.",
      parameters: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Array of folder paths to create, e.g. [\"/Finance/Invoices\", \"/Finance/Receipts\"]",
          },
        },
        required: ["paths"],
      },
    },
    {
      type: "function",
      name: "search_files",
      description:
        "Search cached files by name or content substring across all folders. Use this to find files before reorganizing.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Substring to search in file name or content" },
          mimeType: { type: "string", description: "Optional MIME type filter (e.g. 'image/', 'application/pdf')" },
          limit: { type: "number", description: "Max results (default 20)" },
        },
        required: ["query"],
      },
    },
    {
      type: "function",
      name: "suggest_destination",
      description:
        "Get top-3 suggested destination folders based on historical sorting patterns for similar files. Use before deciding where to move a file.",
      parameters: {
        type: "object",
        properties: {
          filename: { type: "string", description: "Filename to find suggestions for" },
          mimeType: { type: "string", description: "MIME type of the file" },
          content: { type: "string", description: "Content summary or keywords from the file" },
        },
      },
    },
    {
      type: "function",
      name: "get_folder_summary",
      description:
        "Get summary stats for a folder: file count, common MIME types, and recent files. Use to evaluate if a folder is a good destination.",
      parameters: {
        type: "object",
        properties: {
          folderId: { type: "string", description: "Folder ID" },
          path: { type: "string", description: "Folder path (alternative to folderId)" },
        },
      },
    },
    {
      type: "function",
      name: "get_sorting_rules",
      description:
        "Get learned sorting rules/patterns. Shows what file patterns have been sorted where based on past decisions.",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Max rules to return (default 20)" },
        },
      },
    },
    {
      type: "function",
      name: "merge_folders",
      description:
        "Merge two folders: move all files from the source folder into the destination folder, then delete the empty source. Use this to consolidate duplicate or overlapping folders.",
      parameters: {
        type: "object",
        properties: {
          sourceFolderId: { type: "string", description: "Folder ID to merge FROM (will be emptied and deleted)" },
          sourcePath: { type: "string", description: "Folder path to merge FROM (alternative to sourceFolderId)" },
          destFolderId: { type: "string", description: "Folder ID to merge INTO" },
          destPath: { type: "string", description: "Folder path to merge INTO (alternative to destFolderId)" },
          deleteSource: { type: "boolean", description: "Delete the source folder after merging (default true)" },
        },
      },
    },
  ];
  if (kind === "UPLOAD") return all.filter((t) => UPLOAD_TOOLS.has(t.name));
  return all;
}

async function callResponses(input: unknown[], tools: unknown[], maxOutputTokens = 2048) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return null;
  }

  const response = await fetch(`${OPENAI_BASE_URL}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      input,
      tools: tools.length > 0 ? tools : undefined,
      tool_choice: tools.length > 0 ? "auto" : undefined,
      temperature: 0.2,
      max_output_tokens: maxOutputTokens,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`OpenAI error: ${text}`);
  }

  return response.json();
}

function extractToolCalls(response: any): ToolCallItem[] {
  const output = response?.output || [];
  return output.filter((item: ToolCallItem) => item.type === "function_call");
}

function getOutputText(response: any): string {
  if (typeof response?.output_text === "string") return response.output_text;
  const output = response?.output || [];
  const texts: string[] = [];
  for (const item of output) {
    if (item.type === "message") {
      const content = item.content || [];
      for (const part of content) {
        if (part.type === "output_text" && part.text) {
          texts.push(part.text);
        }
      }
    }
  }
  return texts.join("\n");
}

async function finalizeMove(
  ctx: AgentContext,
  destFolderId: string,
  destPath: string,
  rationale?: string
) {
  const mimeType =
    ctx.job.mimeType || (mime.lookup(ctx.job.localPath) as string | false) || undefined;

  const driveFileId = await uploadFileToDrive(
    ctx.drive,
    ctx.job.localPath,
    mimeType || undefined,
    ctx.job.originalFilename,
    destFolderId
  );

  const filePath =
    destPath === "/" ? `/${ctx.job.originalFilename}` : `${destPath}/${ctx.job.originalFilename}`;
  const content = ctx.job.content || ctx.job.originalFilename;
  await prisma.driveFileCache.upsert({
    where: { driveRootId_fileId: { driveRootId: ctx.driveRoot.id, fileId: driveFileId } },
    update: {
      folderId: destFolderId,
      name: ctx.job.originalFilename,
      path: filePath,
      content,
      mimeType: mimeType || undefined,
      size: ctx.job.size || undefined,
    },
    create: {
      driveRootId: ctx.driveRoot.id,
      fileId: driveFileId,
      folderId: destFolderId,
      name: ctx.job.originalFilename,
      path: filePath,
      content,
      mimeType: mimeType || undefined,
      size: ctx.job.size || undefined,
    },
  });

  await prisma.job.update({
    where: { id: ctx.job.id },
    data: {
      status: "COMPLETED",
      destFolderId,
      destPath,
      driveFileId,
    },
  });

  await logEvent(ctx.job.id, "log", "File moved", { destPath, destFolderId, rationale });
  await logEvent(ctx.job.id, "status", "Status -> COMPLETED", { status: "COMPLETED" });
  await logEvent(ctx.job.id, "complete", "Job completed", {
    destPath,
    destFolderId,
    driveFileId,
  });

  // Learn from this decision
  await upsertSortingRule(
    ctx.driveRoot.id,
    ctx.job.originalFilename,
    ctx.job.mimeType,
    ctx.job.content,
    destPath
  );
}

async function resolveDestination(
  ctx: AgentContext,
  destPath?: string,
  destFolderId?: string
) {
  if (destFolderId) {
    const valid = await findFolderById(ctx.driveRoot.id, destFolderId);
    if (!valid) {
      return null;
    }
    return { folderId: valid.folderId, path: valid.path };
  }
  const normalized = normalizePath(destPath);
  if (!normalized) return null;
  const ensured = await ensureFolderPath(
    ctx.drive,
    ctx.driveRoot.id,
    ctx.driveRoot.folderId,
    normalized
  );
  return { folderId: ensured.folderId, path: ensured.path };
}

async function executeToolCall(
  call: ToolCallItem,
  ctx: AgentContext,
  fallbackPath: string
): Promise<ToolResult> {
  const callId = call.call_id || call.id || "";
  let args: Record<string, any> = {};
  if (typeof call.arguments === "string") {
    try {
      args = JSON.parse(call.arguments);
    } catch {
      args = {};
    }
  } else if (typeof call.arguments === "object" && call.arguments) {
    args = call.arguments as Record<string, any>;
  }

  switch (call.name) {
    case "think": {
      await logEvent(ctx.job.id, "log", "Agent reasoning", {
        reasoning: String(args.reasoning || "").slice(0, 1000),
      });
      return { output: JSON.stringify({ call_id: callId, ok: true }) };
    }
    case "list_folders": {
      const prefix = normalizePath(args.prefix) || "";
      const limit = Math.min(Number(args.limit || 50), 200);
      const folders = await prisma.folderCache.findMany({
        where: {
          driveRootId: ctx.driveRoot.id,
          path: prefix ? { startsWith: prefix } : undefined,
        },
        orderBy: { path: "asc" },
        take: limit,
      });
      return {
        output: JSON.stringify({
          call_id: callId,
          folders: folders.map((folder) => ({ path: folder.path, folderId: folder.folderId })),
        }),
      };
    }
    case "search_folders": {
      const query = String(args.query || "").trim();
      if (!query) {
        return { output: JSON.stringify({ call_id: callId, error: "query required" }) };
      }
      const limit = Math.min(Number(args.limit || 50), 200);
      const folders = await prisma.folderCache.findMany({
        where: {
          driveRootId: ctx.driveRoot.id,
          path: { contains: query, mode: "insensitive" },
        },
        orderBy: { path: "asc" },
        take: limit,
      });
      return {
        output: JSON.stringify({
          call_id: callId,
          folders: folders.map((folder) => ({ path: folder.path, folderId: folder.folderId })),
        }),
      };
    }
    case "add_folder": {
      const normalized = normalizePath(args.path);
      if (!normalized) {
        return { output: JSON.stringify({ call_id: callId, error: "invalid path" }) };
      }
      const ensured = await ensureFolderPath(
        ctx.drive,
        ctx.driveRoot.id,
        ctx.driveRoot.folderId,
        normalized
      );
      if (ensured.createdPaths.length > 0) {
        await logEvent(ctx.job.id, "log", `Folder created: ${ensured.createdPaths.join(", ")}`);
      } else {
        await logEvent(ctx.job.id, "log", `Folder already exists: ${ensured.path}`);
      }
      return {
        output: JSON.stringify({ call_id: callId, folderId: ensured.folderId, path: ensured.path }),
      };
    }
    case "move_current_file": {
      if (ctx.job.kind !== "UPLOAD" || !ctx.job.localPath) {
        return { output: JSON.stringify({ call_id: callId, error: "no current upload" }) };
      }
      const resolved = await resolveDestination(ctx, args.destPath, args.destFolderId);
      if (!resolved) {
        return { output: JSON.stringify({ call_id: callId, error: "invalid destination" }) };
      }
      await finalizeMove(ctx, resolved.folderId, resolved.path, args.rationale);
      return {
        output: JSON.stringify({ call_id: callId, ok: true, destPath: resolved.path }),
        done: true,
      };
    }
    case "move_pending_uploads": {
      if (ctx.job.kind !== "UPLOAD") {
        return { output: JSON.stringify({ call_id: callId, error: "only for upload jobs" }) };
      }
      const resolved = await resolveDestination(ctx, args.destPath, args.destFolderId);
      if (!resolved) {
        return { output: JSON.stringify({ call_id: callId, error: "invalid destination" }) };
      }

      const requested = Array.isArray(args.jobIds) ? args.jobIds.map(String) : [];
      const unique = new Set<string>(requested);
      unique.add(ctx.job.id);
      const jobIds = Array.from(unique);

      const jobs = await prisma.job.findMany({ where: { id: { in: jobIds } } });
      const jobMap = new Map(jobs.map((job) => [job.id, job]));
      const results: Array<{ jobId: string; status: string; error?: string }> = [];

      for (const id of jobIds) {
        const target = jobMap.get(id);
        if (!target) {
          results.push({ jobId: id, status: "skipped", error: "job not found" });
          continue;
        }
        if (target.kind !== "UPLOAD") {
          results.push({ jobId: id, status: "skipped", error: "not an upload job" });
          continue;
        }
        if (!target.localPath || !target.originalFilename) {
          results.push({ jobId: id, status: "skipped", error: "missing file data" });
          continue;
        }
        if (id !== ctx.job.id && target.status !== "PENDING") {
          results.push({ jobId: id, status: "skipped", error: `status ${target.status}` });
          continue;
        }

        const mimeType =
          target.mimeType || (mime.lookup(target.localPath) as string | false) || undefined;
        try {
          const driveFileId = await uploadFileToDrive(
            ctx.drive,
            target.localPath,
            mimeType || undefined,
            target.originalFilename,
            resolved.folderId
          );

          const content = target.content || target.originalFilename;
          const filePath =
            resolved.path === "/"
              ? `/${target.originalFilename}`
              : `${resolved.path}/${target.originalFilename}`;
          await prisma.driveFileCache.upsert({
            where: { driveRootId_fileId: { driveRootId: ctx.driveRoot.id, fileId: driveFileId } },
            update: {
              folderId: resolved.folderId,
              name: target.originalFilename,
              path: filePath,
              content,
              mimeType: mimeType || undefined,
              size: target.size || undefined,
            },
            create: {
              driveRootId: ctx.driveRoot.id,
              fileId: driveFileId,
              folderId: resolved.folderId,
              name: target.originalFilename,
              path: filePath,
              content,
              mimeType: mimeType || undefined,
              size: target.size || undefined,
            },
          });

          await prisma.job.update({
            where: { id: target.id },
            data: {
              status: "COMPLETED",
              destFolderId: resolved.folderId,
              destPath: resolved.path,
              driveFileId,
              content,
            },
          });

          await logEvent(target.id, "log", "File moved in batch", {
            destPath: resolved.path,
            destFolderId: resolved.folderId,
            rationale: args.rationale,
            batch: true,
          });
          await logEvent(target.id, "status", "Status -> COMPLETED", { status: "COMPLETED" });
          await logEvent(target.id, "complete", "Job completed", {
            destPath: resolved.path,
            destFolderId: resolved.folderId,
            driveFileId,
            batch: true,
          });
          results.push({ jobId: id, status: "completed" });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Batch upload failed";
          await logEvent(target.id, "error", message);
          results.push({ jobId: id, status: "error", error: message });
        }
      }

      return {
        output: JSON.stringify({ call_id: callId, ok: true, results }),
        done: true,
      };
    }
    case "move_drive_file": {
      const fileId = args.fileId as string | undefined;
      if (!fileId) {
        return { output: JSON.stringify({ call_id: callId, error: "fileId required" }) };
      }
      const resolved = await resolveDestination(ctx, args.destPath, args.destFolderId);
      if (!resolved) {
        return { output: JSON.stringify({ call_id: callId, error: "invalid destination" }) };
      }
      const metadata = await ctx.drive.files.get({
        fileId,
        fields: "id, parents, name",
        supportsAllDrives: true,
      });
      const parents = metadata.data.parents || [];
      const parentMatch = await prisma.folderCache.findFirst({
        where: { driveRootId: ctx.driveRoot.id, folderId: { in: parents } },
      });
      if (!parentMatch) {
        return { output: JSON.stringify({ call_id: callId, error: "file not under root" }) };
      }
      await ctx.drive.files.update({
        fileId,
        addParents: resolved.folderId,
        removeParents: parents.join(","),
        supportsAllDrives: true,
        fields: "id",
      });
      const name = metadata.data.name || fileId;
      const filePath = resolved.path === "/" ? `/${name}` : `${resolved.path}/${name}`;
      const existing = await prisma.driveFileCache.findUnique({
        where: { driveRootId_fileId: { driveRootId: ctx.driveRoot.id, fileId } },
      });
      await prisma.driveFileCache.upsert({
        where: { driveRootId_fileId: { driveRootId: ctx.driveRoot.id, fileId } },
        update: {
          folderId: resolved.folderId,
          name,
          path: filePath,
          content: existing?.content || name,
          mimeType: metadata.data.mimeType || undefined,
          size: metadata.data.size ? Number(metadata.data.size) : undefined,
        },
        create: {
          driveRootId: ctx.driveRoot.id,
          fileId,
          folderId: resolved.folderId,
          name,
          path: filePath,
          content: existing?.content || name,
          mimeType: metadata.data.mimeType || undefined,
          size: metadata.data.size ? Number(metadata.data.size) : undefined,
        },
      });
      await logEvent(ctx.job.id, "log", "Drive file moved", {
        fileId,
        destPath: resolved.path,
        rationale: args.rationale,
      });
      return { output: JSON.stringify({ call_id: callId, ok: true }) };
    }
    case "move_folder": {
      const folderId = args.folderId as string | undefined;
      const targetPath = normalizePath(args.path);
      let sourceFolderId = folderId;
      if (!sourceFolderId && targetPath) {
        const folder = await prisma.folderCache.findFirst({
          where: { driveRootId: ctx.driveRoot.id, path: targetPath },
        });
        sourceFolderId = folder?.folderId;
      }
      if (!sourceFolderId) {
        return { output: JSON.stringify({ call_id: callId, error: "folder not found" }) };
      }
      if (sourceFolderId === ctx.driveRoot.folderId) {
        return { output: JSON.stringify({ call_id: callId, error: "cannot move root folder" }) };
      }
      const resolved = await resolveDestination(ctx, args.destPath, args.destFolderId);
      if (!resolved) {
        return { output: JSON.stringify({ call_id: callId, error: "invalid destination" }) };
      }
      const metadata = await ctx.drive.files.get({
        fileId: sourceFolderId,
        fields: "id, parents, name",
        supportsAllDrives: true,
      });
      const parents = metadata.data.parents || [];
      const parentMatch = await prisma.folderCache.findFirst({
        where: { driveRootId: ctx.driveRoot.id, folderId: { in: parents } },
      });
      if (!parentMatch) {
        return { output: JSON.stringify({ call_id: callId, error: "folder not under root" }) };
      }
      await ctx.drive.files.update({
        fileId: sourceFolderId,
        addParents: resolved.folderId,
        removeParents: parents.join(","),
        supportsAllDrives: true,
        fields: "id",
      });
      await refreshFolderCache(ctx.drive, ctx.driveRoot.id, ctx.driveRoot.folderId);
      await logEvent(ctx.job.id, "log", "Folder moved", {
        folderId: sourceFolderId,
        destPath: resolved.path,
        rationale: args.rationale,
      });
      return { output: JSON.stringify({ call_id: callId, ok: true }) };
    }
    case "ask_user": {
      const title = String(args.title || "Agent needs guidance");
      const reasoning = String(args.reasoning || "Need user input");
      const fallback = normalizePath(args.fallbackPath) || fallbackPath;
      const choices = Array.isArray(args.choices) ? args.choices : [];
      const enrichedChoices = choices.length
        ? choices
        : [
          { type: "pickExisting", label: "Pick existing folder" },
          { type: "custom", label: "Custom folder name" },
          { type: "misc", label: `Move to ${fallback}`, path: fallback },
        ];

      const question = await prisma.agentQuestion.create({
        data: {
          jobId: ctx.job.id,
          title,
          reasoning,
          choices: enrichedChoices,
        },
      });

      await updateStatus(ctx.job.id, "AWAITING_CONFIRMATION");
      await logEvent(ctx.job.id, "question", "Agent asked a question", {
        id: question.id,
        title,
        reasoning,
        choices: enrichedChoices,
      });

      const { answer, status } = await waitForAnswer(
        question.id,
        TIMEOUT_MINUTES * 60 * 1000,
        { type: "misc", path: fallback }
      );

      if (status === "AUTO_RESOLVED") {
        await logEvent(ctx.job.id, "log", "Agent auto-resolved after timeout", { path: fallback });
      }

      if (ctx.job.kind !== "UPLOAD") {
        return {
          output: JSON.stringify({ call_id: callId, answer, status }),
        };
      }

      if (answer.type === "pickExisting" && answer.folderId) {
        const resolved = await resolveDestination(ctx, undefined, answer.folderId);
        if (!resolved) {
          return { output: JSON.stringify({ call_id: callId, error: "invalid folderId" }) };
        }
        await finalizeMove(ctx, resolved.folderId, resolved.path, "User selected existing folder");
        return { output: JSON.stringify({ call_id: callId, ok: true }), done: true };
      }

      if (answer.type === "custom" && answer.value) {
        const resolved = await resolveDestination(ctx, `/${answer.value}`, undefined);
        if (!resolved) {
          return { output: JSON.stringify({ call_id: callId, error: "invalid custom path" }) };
        }
        await finalizeMove(ctx, resolved.folderId, resolved.path, "User provided custom folder");
        return { output: JSON.stringify({ call_id: callId, ok: true }), done: true };
      }

      if (answer.path) {
        const resolved = await resolveDestination(ctx, answer.path, undefined);
        if (!resolved) {
          return { output: JSON.stringify({ call_id: callId, error: "invalid path" }) };
        }
        await finalizeMove(ctx, resolved.folderId, resolved.path, "User selected path");
        return { output: JSON.stringify({ call_id: callId, ok: true }), done: true };
      }

      return { output: JSON.stringify({ call_id: callId, error: "no actionable answer" }) };
    }
    case "delete_folders": {
      const inputFolderIds: string[] = [];
      const inputPaths: string[] = [];
      if (args.folderId) inputFolderIds.push(String(args.folderId));
      if (Array.isArray(args.folderIds)) {
        for (const id of args.folderIds) inputFolderIds.push(String(id));
      }
      if (args.path) inputPaths.push(String(args.path));
      if (Array.isArray(args.paths)) {
        for (const p of args.paths) inputPaths.push(String(p));
      }

      const normalizedPaths = inputPaths
        .map((p) => normalizePath(p))
        .filter((p): p is string => Boolean(p));

      const folderIds: string[] = [];
      const pathById = new Map<string, string>();

      for (const id of inputFolderIds) {
        const valid = await findFolderById(ctx.driveRoot.id, id);
        if (valid) {
          if (valid.folderId !== ctx.driveRoot.folderId) {
            folderIds.push(valid.folderId);
            pathById.set(valid.folderId, valid.path);
          }
        }
      }

      for (const p of normalizedPaths) {
        const folder = await prisma.folderCache.findFirst({
          where: { driveRootId: ctx.driveRoot.id, path: p },
        });
        if (folder && folder.folderId !== ctx.driveRoot.folderId) {
          folderIds.push(folder.folderId);
          pathById.set(folder.folderId, folder.path);
        }
      }

      const uniqueIds = Array.from(new Set(folderIds));
      if (uniqueIds.length === 0) {
        return { output: JSON.stringify({ call_id: callId, error: "no valid folders found" }) };
      }

      const labelList = truncateList(
        uniqueIds.map((id) => pathById.get(id) || id)
      ).join(", ");

      const question = await prisma.agentQuestion.create({
        data: {
          jobId: ctx.job.id,
          title: `Confirm delete (${uniqueIds.length} folders)`,
          reasoning: `Delete: ${labelList}`,
          choices: [
            { type: "confirm", label: "Delete" },
            { type: "cancel", label: "Cancel" },
          ],
        },
      });

      await updateStatus(ctx.job.id, "AWAITING_CONFIRMATION");
      await logEvent(ctx.job.id, "question", "Delete confirmation required", {
        id: question.id,
        title: question.title,
        reasoning: question.reasoning,
        choices: question.choices,
      });

      const { answer } = await waitForAnswer(
        question.id,
        TIMEOUT_MINUTES * 60 * 1000,
        { type: "cancel" }
      );

      if (answer.type === "confirm") {
        const results: Array<{ folderId: string; status: string; error?: string }> = [];
        for (const folderId of uniqueIds) {
          try {
            await ctx.drive.files.delete({ fileId: folderId, supportsAllDrives: true });

            // Sync: Remove from cache
            try {
              const path = pathById.get(folderId);
              if (path) {
                // Delete children first
                await prisma.folderCache.deleteMany({
                  where: { driveRootId: ctx.driveRoot.id, path: { startsWith: path + "/" } },
                });
              }
              // Delete folder
              await prisma.folderCache.deleteMany({
                where: { driveRootId: ctx.driveRoot.id, folderId },
              });
            } catch (err) {
              console.error("DB delete failed", err);
            }

            await logEvent(ctx.job.id, "log", "Folder deleted", {
              folderId,
              path: pathById.get(folderId),
            });
            results.push({ folderId, status: "deleted" });
          } catch (error) {
            const message = error instanceof Error ? error.message : "Delete folder failed";
            await logEvent(ctx.job.id, "error", message, {
              folderId,
              path: pathById.get(folderId),
            });
            results.push({ folderId, status: "error", error: message });
          }
        }
        return { output: JSON.stringify({ call_id: callId, deleted: true, results }) };
      }

      return { output: JSON.stringify({ call_id: callId, deleted: false }) };
    }
    case "delete_file": {
      const inputFileIds: string[] = [];
      if (args.fileId) inputFileIds.push(String(args.fileId));
      if (Array.isArray(args.fileIds)) {
        for (const id of args.fileIds) inputFileIds.push(String(id));
      }
      const uniqueIds = Array.from(new Set(inputFileIds));
      if (uniqueIds.length === 0) {
        return { output: JSON.stringify({ call_id: callId, error: "fileId required" }) };
      }

      const validIds: string[] = [];
      const nameById = new Map<string, string>();

      for (const fileId of uniqueIds) {
        const fileMeta = await ctx.drive.files.get({
          fileId,
          fields: "id, parents, name",
          supportsAllDrives: true,
        });
        const parents = fileMeta.data.parents || [];
        const parentMatch = await prisma.folderCache.findFirst({
          where: { driveRootId: ctx.driveRoot.id, folderId: { in: parents } },
        });
        if (!parentMatch) {
          continue;
        }
        validIds.push(fileId);
        nameById.set(fileId, fileMeta.data.name || args.name || fileId);
      }

      if (validIds.length === 0) {
        return { output: JSON.stringify({ call_id: callId, error: "files not under root" }) };
      }

      const labelList = truncateList(validIds.map((id) => nameById.get(id) || id)).join(", ");
      const question = await prisma.agentQuestion.create({
        data: {
          jobId: ctx.job.id,
          title: `Confirm delete (${validIds.length} files)`,
          reasoning: `Delete: ${labelList}`,
          choices: [
            { type: "confirm", label: "Delete" },
            { type: "cancel", label: "Cancel" },
          ],
        },
      });

      await updateStatus(ctx.job.id, "AWAITING_CONFIRMATION");
      await logEvent(ctx.job.id, "question", "Delete confirmation required", {
        id: question.id,
        title: question.title,
        reasoning: question.reasoning,
        choices: question.choices,
      });

      const { answer } = await waitForAnswer(
        question.id,
        TIMEOUT_MINUTES * 60 * 1000,
        { type: "cancel" }
      );

      if (answer.type === "confirm") {
        const results: Array<{ fileId: string; status: string; error?: string }> = [];
        for (const fileId of validIds) {
          try {
            await ctx.drive.files.delete({ fileId, supportsAllDrives: true });

            // Sync: Remove from cache
            try {
              await prisma.driveFileCache.deleteMany({
                where: { driveRootId: ctx.driveRoot.id, fileId },
              });
            } catch (err) {
              console.error("DB delete failed", err);
            }

            await logEvent(ctx.job.id, "log", "File deleted", { fileId });
            results.push({ fileId, status: "deleted" });
          } catch (error) {
            const message = error instanceof Error ? error.message : "Delete file failed";
            await logEvent(ctx.job.id, "error", message, { fileId });
            results.push({ fileId, status: "error", error: message });
          }
        }
        return { output: JSON.stringify({ call_id: callId, deleted: true, results }) };
      }

      return { output: JSON.stringify({ call_id: callId, deleted: false }) };
    }
    case "read_file_content": {
      const fileId = String(args.fileId || "");
      if (!fileId) {
        return { output: JSON.stringify({ call_id: callId, error: "fileId required" }) };
      }
      const cached = await prisma.driveFileCache.findUnique({
        where: { driveRootId_fileId: { driveRootId: ctx.driveRoot.id, fileId } },
      });
      if (!cached) {
        return { output: JSON.stringify({ call_id: callId, error: "file not found in cache" }) };
      }
      return {
        output: JSON.stringify({
          call_id: callId,
          fileId,
          name: cached.name,
          path: cached.path,
          content: cached.content,
          mimeType: cached.mimeType,
          size: cached.size,
        }),
      };
    }
    case "rename_file": {
      const fileId = String(args.fileId || "");
      const newName = String(args.newName || "").trim();
      if (!fileId || !newName) {
        return { output: JSON.stringify({ call_id: callId, error: "fileId and newName required" }) };
      }
      const metadata = await ctx.drive.files.get({
        fileId,
        fields: "id, parents, name",
        supportsAllDrives: true,
      });
      const parents = metadata.data.parents || [];
      const parentMatch = await prisma.folderCache.findFirst({
        where: { driveRootId: ctx.driveRoot.id, folderId: { in: parents } },
      });
      if (!parentMatch) {
        return { output: JSON.stringify({ call_id: callId, error: "file not under root" }) };
      }
      await ctx.drive.files.update({
        fileId,
        requestBody: { name: newName },
        supportsAllDrives: true,
        fields: "id",
      });
      const newPath = parentMatch.path === "/"
        ? `/${newName}`
        : `${parentMatch.path}/${newName}`;
      await prisma.driveFileCache.updateMany({
        where: { driveRootId: ctx.driveRoot.id, fileId },
        data: { name: newName, path: newPath },
      });
      await logEvent(ctx.job.id, "log", `File renamed to "${newName}"`, { fileId, newName });
      return { output: JSON.stringify({ call_id: callId, ok: true, newName, newPath }) };
    }
    case "rename_folder": {
      const folderId = String(args.folderId || "");
      const newName = String(args.newName || "").trim();
      if (!folderId || !newName) {
        return { output: JSON.stringify({ call_id: callId, error: "folderId and newName required" }) };
      }

      const folder = await prisma.folderCache.findFirst({
        where: { driveRootId: ctx.driveRoot.id, folderId },
      });
      if (!folder || !folder.path) {
        return { output: JSON.stringify({ call_id: callId, error: "folder not found in cache" }) };
      }

      const oldPath = folder.path; // e.g. /Clients/Obsolate
      const parentPath = oldPath.substring(0, oldPath.lastIndexOf("/"));
      const newPath = parentPath === "" ? `/${newName}` : `${parentPath}/${newName}`;

      try {
        await ctx.drive.files.update({
          fileId: folderId,
          requestBody: { name: newName },
          supportsAllDrives: true,
          fields: "id",
        });

        // Update target folder
        await prisma.folderCache.updateMany({
          where: { driveRootId: ctx.driveRoot.id, folderId },
          data: { name: newName, path: newPath },
        });

        // Cascade update paths for children folders
        const childFolders = await prisma.folderCache.findMany({
          where: {
            driveRootId: ctx.driveRoot.id,
            path: { startsWith: oldPath + "/" }
          }
        });

        for (const child of childFolders) {
          if (child.path) {
            const updated = newPath + child.path.substring(oldPath.length);
            await prisma.folderCache.update({
              where: { id: child.id },
              data: { path: updated }
            });
          }
        }

        // Cascade update paths for children files
        const childFiles = await prisma.driveFileCache.findMany({
          where: {
            driveRootId: ctx.driveRoot.id,
            path: { startsWith: oldPath + "/" }
          }
        });

        for (const f of childFiles) {
          if (f.path) {
            const updated = newPath + f.path.substring(oldPath.length);
            await prisma.driveFileCache.update({
              where: { id: f.id },
              data: { path: updated }
            });
          }
        }

        await logEvent(ctx.job.id, "log", `Folder renamed from "${folder.name}" to "${newName}"`, { folderId, oldPath, newPath });
        return { output: JSON.stringify({ call_id: callId, ok: true, newName, newPath }) };

      } catch (e) {
        const msg = e instanceof Error ? e.message : "Rename failed";
        return { output: JSON.stringify({ call_id: callId, error: msg }) };
      }
    }
    case "batch_move_files": {
      const fileIds = Array.isArray(args.fileIds) ? args.fileIds.map(String) : [];
      if (fileIds.length === 0) {
        return { output: JSON.stringify({ call_id: callId, error: "fileIds required" }) };
      }
      const resolved = await resolveDestination(ctx, args.destPath, args.destFolderId);
      if (!resolved) {
        return { output: JSON.stringify({ call_id: callId, error: "invalid destination" }) };
      }
      const results: Array<{ fileId: string; status: string; error?: string }> = [];
      for (const fileId of fileIds) {
        try {
          const metadata = await ctx.drive.files.get({
            fileId,
            fields: "id, parents, name",
            supportsAllDrives: true,
          });
          const parents = metadata.data.parents || [];
          const parentMatch = await prisma.folderCache.findFirst({
            where: { driveRootId: ctx.driveRoot.id, folderId: { in: parents } },
          });
          if (!parentMatch) {
            results.push({ fileId, status: "skipped", error: "not under root" });
            continue;
          }
          await ctx.drive.files.update({
            fileId,
            addParents: resolved.folderId,
            removeParents: parents.join(","),
            supportsAllDrives: true,
            fields: "id",
          });
          const name = metadata.data.name || fileId;
          const filePath = resolved.path === "/" ? `/${name}` : `${resolved.path}/${name}`;
          const existing = await prisma.driveFileCache.findUnique({
            where: { driveRootId_fileId: { driveRootId: ctx.driveRoot.id, fileId } },
          });
          await prisma.driveFileCache.upsert({
            where: { driveRootId_fileId: { driveRootId: ctx.driveRoot.id, fileId } },
            update: { folderId: resolved.folderId, name, path: filePath },
            create: {
              driveRootId: ctx.driveRoot.id,
              fileId,
              folderId: resolved.folderId,
              name,
              path: filePath,
              content: existing?.content || name,
              mimeType: metadata.data.mimeType || undefined,
              size: metadata.data.size ? Number(metadata.data.size) : undefined,
            },
          });
          results.push({ fileId, status: "moved" });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Move failed";
          results.push({ fileId, status: "error", error: message });
        }
      }
      await logEvent(ctx.job.id, "log", `Batch moved ${results.filter(r => r.status === "moved").length}/${fileIds.length} files`, {
        destPath: resolved.path,
        rationale: args.rationale,
        results,
      });
      return { output: JSON.stringify({ call_id: callId, ok: true, results }) };
    }
    case "list_files": {
      const folderId = args.folderId as string | undefined;
      const folderPath = normalizePath(args.path);
      const limit = Math.min(Number(args.limit || 50), 200);
      let targetFolderId = folderId;
      if (!targetFolderId && folderPath) {
        const folder = await prisma.folderCache.findFirst({
          where: { driveRootId: ctx.driveRoot.id, path: folderPath },
        });
        targetFolderId = folder?.folderId;
      }
      if (!targetFolderId) {
        return { output: JSON.stringify({ call_id: callId, error: "folder not found" }) };
      }
      const files = await prisma.driveFileCache.findMany({
        where: { driveRootId: ctx.driveRoot.id, folderId: targetFolderId },
        take: limit,
        select: { fileId: true, name: true, path: true, content: true, mimeType: true, size: true },
      });
      return {
        output: JSON.stringify({ call_id: callId, files }),
      };
    }
    case "create_folder_structure": {
      const paths = Array.isArray(args.paths) ? args.paths : [];
      if (paths.length === 0) {
        return { output: JSON.stringify({ call_id: callId, error: "paths required" }) };
      }
      const results: Array<{ path: string; folderId: string; created: string[] }> = [];
      for (const rawPath of paths) {
        const normalized = normalizePath(String(rawPath));
        if (!normalized) continue;
        const ensured = await ensureFolderPath(
          ctx.drive,
          ctx.driveRoot.id,
          ctx.driveRoot.folderId,
          normalized
        );
        results.push({ path: ensured.path, folderId: ensured.folderId, created: ensured.createdPaths });
      }
      const allCreated = results.flatMap((r) => r.created);
      if (allCreated.length > 0) {
        await logEvent(ctx.job.id, "log", `Created folders: ${allCreated.join(", ")}`);
      }
      return { output: JSON.stringify({ call_id: callId, ok: true, results }) };
    }
    case "search_files": {
      const query = String(args.query || "").trim();
      if (!query) {
        return { output: JSON.stringify({ call_id: callId, error: "query required" }) };
      }
      const mimeFilter = args.mimeType ? String(args.mimeType) : undefined;
      const limit = Math.min(Number(args.limit || 20), 50);
      const files = await prisma.driveFileCache.findMany({
        where: {
          driveRootId: ctx.driveRoot.id,
          OR: [
            { name: { contains: query, mode: "insensitive" } },
            { content: { contains: query, mode: "insensitive" } },
          ],
          ...(mimeFilter ? { mimeType: { contains: mimeFilter } } : {}),
        },
        take: limit,
        select: { fileId: true, name: true, path: true, content: true, mimeType: true, size: true },
      });
      return { output: JSON.stringify({ call_id: callId, files }) };
    }
    case "suggest_destination": {
      const filename = String(args.filename || "");
      const mimeType = args.mimeType ? String(args.mimeType) : null;
      const content = args.content ? String(args.content) : null;

      const recentJobs = await prisma.job.findMany({
        where: {
          status: "COMPLETED",
          kind: "UPLOAD",
          destPath: { not: null },
          ...(mimeType ? { mimeType: { contains: mimeType.split("/")[0] } } : {}),
        },
        orderBy: { updatedAt: "desc" },
        take: 30,
        select: { originalFilename: true, mimeType: true, content: true, destPath: true },
      });

      const scores = new Map<string, { count: number; score: number }>();
      for (const j of recentJobs) {
        if (!j.destPath) continue;
        const entry = scores.get(j.destPath) || { count: 0, score: 0 };
        entry.count += 1;
        if (mimeType && j.mimeType && j.mimeType.split("/")[0] === mimeType.split("/")[0]) {
          entry.score += 2;
        }
        if (content && j.content) {
          const words = content.toLowerCase().split(/\s+/);
          const jWords = j.content.toLowerCase();
          for (const w of words) {
            if (w.length > 3 && jWords.includes(w)) entry.score += 1;
          }
        }
        // Filename similarity
        if (filename && j.originalFilename) {
          const fWords = filename.toLowerCase().replace(/[^a-z0-9]/g, " ").split(/\s+/);
          const jName = j.originalFilename.toLowerCase();
          for (const w of fWords) {
            if (w.length > 2 && jName.includes(w)) entry.score += 1;
          }
        }
        entry.score += 1;
        scores.set(j.destPath, entry);
      }

      const suggestions = Array.from(scores.entries())
        .sort((a, b) => b[1].score - a[1].score)
        .slice(0, 3)
        .map(([path, data]) => ({ path, score: data.score, count: data.count }));

      return { output: JSON.stringify({ call_id: callId, suggestions }) };
    }
    case "get_folder_summary": {
      const folderId = args.folderId as string | undefined;
      const folderPath = normalizePath(args.path);
      let targetFolderId = folderId;
      if (!targetFolderId && folderPath) {
        const folder = await prisma.folderCache.findFirst({
          where: { driveRootId: ctx.driveRoot.id, path: folderPath },
        });
        targetFolderId = folder?.folderId;
      }
      if (!targetFolderId) {
        return { output: JSON.stringify({ call_id: callId, error: "folder not found" }) };
      }
      const files = await prisma.driveFileCache.findMany({
        where: { driveRootId: ctx.driveRoot.id, folderId: targetFolderId },
        select: { name: true, mimeType: true, size: true, updatedAt: true },
        orderBy: { updatedAt: "desc" },
      });
      const mimeCount = new Map<string, number>();
      for (const f of files) {
        const m = f.mimeType || "unknown";
        mimeCount.set(m, (mimeCount.get(m) || 0) + 1);
      }
      const topMimes = Array.from(mimeCount.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([mime, count]) => ({ mime, count }));

      return {
        output: JSON.stringify({
          call_id: callId,
          fileCount: files.length,
          commonTypes: topMimes,
          recentFiles: files.slice(0, 5).map((f) => ({ name: f.name, mimeType: f.mimeType })),
        }),
      };
    }
    case "get_sorting_rules": {
      const limit = Math.min(Number(args.limit || 20), 50);
      const rules = await prisma.sortingRule.findMany({
        where: { driveRootId: ctx.driveRoot.id },
        orderBy: [{ confidence: "desc" }, { hitCount: "desc" }],
        take: limit,
      });
      return {
        output: JSON.stringify({
          call_id: callId,
          rules: rules.map((r) => ({
            pattern: r.pattern,
            destination: r.destination,
            confidence: r.confidence,
            hitCount: r.hitCount,
          })),
        }),
      };
    }
    case "merge_folders": {
      // 1. Resolve source folder
      let srcFolderId = args.sourceFolderId as string | undefined;
      const srcPath = normalizePath(args.sourcePath);
      if (!srcFolderId && srcPath) {
        const f = await prisma.folderCache.findFirst({
          where: { driveRootId: ctx.driveRoot.id, path: srcPath },
        });
        srcFolderId = f?.folderId;
      }
      if (!srcFolderId) return { output: JSON.stringify({ call_id: callId, error: "source folder not found" }) };
      if (srcFolderId === ctx.driveRoot.folderId) return { output: JSON.stringify({ call_id: callId, error: "cannot merge root folder" }) };

      // 2. Resolve destination folder
      const mergeDestResolved = await resolveDestination(ctx, args.destPath, args.destFolderId);
      if (!mergeDestResolved) return { output: JSON.stringify({ call_id: callId, error: "destination not found" }) };
      if (srcFolderId === mergeDestResolved.folderId) return { output: JSON.stringify({ call_id: callId, error: "source and destination are the same" }) };

      // 3. List all files in source
      const sourceFiles = await ctx.drive.files.list({
        q: `'${srcFolderId}' in parents and trashed=false and mimeType!='${FOLDER_MIME}'`,
        fields: "files(id, name)",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        pageSize: 200,
      });
      const mergeFiles = sourceFiles.data.files || [];

      // 4. List subfolders in source
      const sourceSubfolders = await ctx.drive.files.list({
        q: `'${srcFolderId}' in parents and trashed=false and mimeType='${FOLDER_MIME}'`,
        fields: "files(id, name)",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        pageSize: 200,
      });
      const mergeSubs = sourceSubfolders.data.files || [];

      // 5. Move all files to destination
      let mergeMoved = 0;
      for (const file of mergeFiles) {
        if (!file.id) continue;
        try {
          await ctx.drive.files.update({
            fileId: file.id,
            addParents: mergeDestResolved.folderId,
            removeParents: srcFolderId,
            supportsAllDrives: true,
            fields: "id",
          });
          const filePath = mergeDestResolved.path === "/"
            ? `/${file.name}` : `${mergeDestResolved.path}/${file.name}`;
          await prisma.driveFileCache.updateMany({
            where: { driveRootId: ctx.driveRoot.id, fileId: file.id },
            data: { folderId: mergeDestResolved.folderId, path: filePath },
          });
          mergeMoved++;
        } catch { /* skip individual failures */ }
      }

      // 6. Move subfolders to destination
      let mergeMovedFolders = 0;
      for (const sub of mergeSubs) {
        if (!sub.id) continue;
        try {
          await ctx.drive.files.update({
            fileId: sub.id,
            addParents: mergeDestResolved.folderId,
            removeParents: srcFolderId,
            supportsAllDrives: true,
            fields: "id",
          });
          mergeMovedFolders++;
        } catch { /* skip */ }
      }

      // 7. Delete source if requested (default true)
      const shouldDeleteSource = args.deleteSource !== false;
      if (shouldDeleteSource) {
        try {
          await ctx.drive.files.delete({ fileId: srcFolderId, supportsAllDrives: true });
        } catch { /* ignore */ }
      }

      // 8. Refresh cache
      await refreshFolderCache(ctx.drive, ctx.driveRoot.id, ctx.driveRoot.folderId);

      await logEvent(ctx.job.id, "log",
        `Merged ${mergeMoved} files and ${mergeMovedFolders} subfolders into ${mergeDestResolved.path}${shouldDeleteSource ? " (source deleted)" : ""}`,
        { srcFolderId, destPath: mergeDestResolved.path, moved: mergeMoved, movedFolders: mergeMovedFolders, sourceDeleted: shouldDeleteSource }
      );

      return { output: JSON.stringify({ call_id: callId, ok: true, moved: mergeMoved, movedFolders: mergeMovedFolders, sourceDeleted: shouldDeleteSource }) };
    }
    default:
      return { output: JSON.stringify({ call_id: callId, error: "unknown tool" }) };
  }
}

async function runAgentStep(
  ctx: AgentContext,
  step: string,
  userContent: Array<{ type: string; text?: string; image_url?: string }>,
  options: { maxIterations?: number; maxTokens?: number } = {}
) {
  const maxIterations = options.maxIterations ?? 5;
  const maxTokens = options.maxTokens ?? 2048;
  const tools = getTools(ctx.job.kind);
  const input: any[] = [
    {
      role: "system",
      content: [
        {
          type: "input_text",
          text: buildSystemPrompt(
            ctx.driveRoot.name,
            ctx.driveRoot.description,
            ctx.instructionContext,
            ctx.job.kind,
            ctx.recentDecisions,
            ctx.sortingRules
          ),
        },
      ],
    },
    { role: "user", content: userContent },
  ];

  const fallbackPath = `/Misc/${formatYear(ctx.now)}`;

  if (!process.env.OPENAI_API_KEY) {
    await logEvent(ctx.job.id, "log", `OpenAI key missing; skipping agent step: ${step}`);
    return false;
  }

  let iterations = 0;
  while (iterations < maxIterations) {
    iterations += 1;
    await logEvent(ctx.job.id, "log", `Agent step ${step} (iteration ${iterations}/${maxIterations})`);
    let response: any;
    try {
      response = await callResponses(input, tools, maxTokens);
    } catch (error) {
      const message = error instanceof Error ? error.message : "OpenAI error";
      await logEvent(ctx.job.id, "error", message);
      if (iterations < maxIterations) {
        await logEvent(ctx.job.id, "log", "Retrying after error...");
        await new Promise((resolve) => setTimeout(resolve, 2000));
        continue;
      }
      return false;
    }
    if (!response) {
      return false;
    }

    input.push(...(response.output || []));
    const toolCalls = extractToolCalls(response);

    if (toolCalls.length === 0) {
      const outputText = getOutputText(response);
      if (outputText) {
        await logEvent(ctx.job.id, "log", "Agent output", { text: outputText.slice(0, 500) });
      }
      return false;
    }

    let done = false;

    // Split into read-only tools (can run in parallel) and terminal tools (must run sequentially)
    const terminalTools = new Set([
      "move_current_file", "move_pending_uploads", "move_drive_file", "move_folder",
      "ask_user", "delete_folders", "delete_file", "batch_move_files",
      "rename_file", "rename_folder", "merge_folders",
    ]);
    const independentCalls = toolCalls.filter((c) => !terminalTools.has(c.name));
    const sequentialCalls = toolCalls.filter((c) => terminalTools.has(c.name));

    // Run read-only/independent calls in parallel
    if (independentCalls.length > 0) {
      const results = await Promise.all(
        independentCalls.map(async (call) => ({
          call,
          result: await executeToolCall(call, ctx, fallbackPath),
        }))
      );
      for (const { call, result } of results) {
        input.push({
          type: "function_call_output",
          call_id: call.call_id || call.id,
          output: result.output,
        });
        if (result.done) done = true;
      }
    }

    // Run terminal/mutating calls sequentially
    if (!done) {
      for (const call of sequentialCalls) {
        const result = await executeToolCall(call, ctx, fallbackPath);
        input.push({
          type: "function_call_output",
          call_id: call.call_id || call.id,
          output: result.output,
        });
        if (result.done) {
          done = true;
          break;
        }
      }
    }

    if (done) {
      return true;
    }
  }

  return false;
}

async function cleanupLocalFiles(jobId: string, localPath: string | null) {
  if (!localPath) return;
  try {
    await fs.unlink(localPath);
  } catch {
    // file may already be deleted
  }
  // clean up any preview files for this job
  const previewPatterns = [
    path.join(previewsDir, `${jobId}-page1.png`),
    path.join(previewsDir, `${jobId}-content-preview.png`),
    path.join(previewsDir, `${jobId}-preview.png`),
  ];
  for (const p of previewPatterns) {
    try {
      await fs.unlink(p);
    } catch {
      // ignore
    }
  }
}

async function processJob(jobId: string) {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) return;

  if (job.status !== "PENDING" && job.status !== "PROCESSING") {
    await logEvent(jobId, "log", `Skipping job with status ${job.status}`);
    return;
  }

  await updateStatus(jobId, "PROCESSING");

  const driveRoot = await prisma.driveRoot.findUnique({ where: { userId: job.userId } });
  if (!driveRoot) {
    await logEvent(jobId, "error", "No root folder configured");
    await updateStatus(jobId, "FAILED");
    return;
  }

  const drive = await getDriveClient(job.userId);
  ensureLocalDirs();

  await logEvent(jobId, "log", "Refreshing folder cache");
  await refreshFolderCache(drive, driveRoot.id, driveRoot.folderId);

  await logEvent(jobId, "log", "Building drive tree snapshot");
  const treeSnapshot = await buildTreeSnapshot(driveRoot.id);

  await logEvent(jobId, "log", "Loading recent decisions for context");
  const recentDecisions = await buildRecentDecisions(job.userId);

  const pendingUploadsRaw = await prisma.job.findMany({
    where: {
      userId: job.userId,
      kind: "UPLOAD",
      status: "PENDING",
      NOT: { id: job.id },
    },
    orderBy: { createdAt: "asc" },
    take: BATCH_LIMIT,
  });
  const pendingUploads = pendingUploadsRaw.map((item) => ({
    id: item.id,
    filename: item.originalFilename || "(unknown)",
    mimeType: item.mimeType,
    size: item.size ?? null,
  }));

  const pendingInstructions = await prisma.agentInstruction.findMany({
    where: { driveRootId: driveRoot.id, appliedAt: null },
    orderBy: { createdAt: "asc" },
    take: 5,
  });
  if (pendingInstructions.length > 0) {
    await prisma.agentInstruction.updateMany({
      where: { id: { in: pendingInstructions.map((note) => note.id) } },
      data: { appliedAt: new Date() },
    });
    await logEvent(jobId, "log", "Applied user instructions", {
      count: pendingInstructions.length,
    });
  }
  const instructionContext = pendingInstructions.map((note) => `- ${note.content}`).join("\n");

  // Load learned sorting rules
  const topRules = await prisma.sortingRule.findMany({
    where: { driveRootId: driveRoot.id },
    orderBy: [{ confidence: "desc" }, { hitCount: "desc" }],
    take: 20,
  });
  const sortingRulesText = topRules.length > 0
    ? topRules.map((r) => `  "${r.pattern}" → ${r.destination} (confidence: ${r.confidence.toFixed(2)}, hits: ${r.hitCount})`).join("\n")
    : "";

  // ── Content extraction: do ALL extraction upfront in a single pass ──
  let derivedContent: string | null = job.content || null;
  let ocrText = "";
  let previewBase64: string | null = null;

  if (job.kind === "UPLOAD" && job.localPath && job.originalFilename) {
    // 1. PDF text extraction
    if (isPdf(job.mimeType, job.localPath)) {
      const pdfText = await extractPdfText(job.localPath);
      if (pdfText.trim()) {
        ocrText = pdfText.trim();
        if (!derivedContent) derivedContent = summarizeText(pdfText);
      } else {
        // PDF has no text layer — render page 1 and OCR it
        const previewPath = path.join(previewsDir, `${job.id}-page1.png`);
        try {
          await renderPdfFirstPageToPng(job.localPath, previewPath);
          const ocrResult = await ocrImage(previewPath);
          if (ocrResult.trim()) {
            ocrText = ocrResult.trim();
            if (!derivedContent) derivedContent = summarizeText(ocrResult);
          }
        } catch {
          await logEvent(jobId, "log", "OCR failed on PDF preview");
        }
      }
    }

    // 2. Image OCR
    if (!ocrText && isImage(job.mimeType, job.localPath)) {
      try {
        const ocrResult = await ocrImage(job.localPath);
        if (ocrResult.trim()) {
          ocrText = ocrResult.trim();
          if (!derivedContent) derivedContent = summarizeText(ocrResult);
        }
      } catch {
        await logEvent(jobId, "log", "OCR failed on image");
      }
    }

    // 3. Vision preview for images/PDFs (skip if we already have good OCR text)
    if (isPdf(job.mimeType, job.localPath) || isImage(job.mimeType, job.localPath)) {
      const hasGoodText = ocrText.length > 100;

      if (!hasGoodText) {
        try {
          const sourceForPreview = isPdf(job.mimeType, job.localPath)
            ? path.join(previewsDir, `${job.id}-page1.png`)
            : job.localPath;
          const previewPath = path.join(previewsDir, `${job.id}-preview.png`);

          // Ensure source exists for PDF (page render may have happened above)
          if (isPdf(job.mimeType, job.localPath)) {
            try {
              await fs.access(sourceForPreview);
            } catch {
              await renderPdfFirstPageToPng(job.localPath, sourceForPreview);
            }
          }

          // Use proper resize at 512px instead of 32px pixelation
          await createResizedPreview(sourceForPreview, previewPath, 512);
          const previewBuffer = await fs.readFile(previewPath);
          previewBase64 = previewBuffer.toString("base64");

          // Use vision model to describe content if we still don't have good content
          if (!derivedContent || derivedContent === job.originalFilename) {
            const visionSummary = await describeImageWithModel(
              "Describe the file content in 8-12 words for organizing.",
              previewBase64
            );
            if (visionSummary) {
              derivedContent = visionSummary;
            }
          }
        } catch {
          await logEvent(jobId, "log", "Vision preview generation failed");
        }
      } else {
        await logEvent(jobId, "log", "Skipping vision — good OCR text available");
      }
    }

    // 4. Fallback to filename
    if (!derivedContent) {
      derivedContent = job.originalFilename;
    }

    // Persist derived content
    if (!job.content && derivedContent) {
      await prisma.job.update({
        where: { id: job.id },
        data: { content: derivedContent },
      });
    }
  }

  // Metadata extraction removed — agent interprets content directly
  const structuredMetadata = "";

  const now = new Date();
  const ctx: AgentContext = {
    job: {
      id: job.id,
      userId: job.userId,
      kind: job.kind,
      originalFilename: job.originalFilename || "",
      content: derivedContent,
      mimeType: job.mimeType,
      localPath: job.localPath || null,
      size: job.size,
    },
    pendingUploads,
    drive,
    driveRoot: {
      id: driveRoot.id,
      folderId: driveRoot.folderId,
      name: driveRoot.name ?? null,
      description: driveRoot.description ?? null,
    },
    now,
    instructionContext,
    treeSnapshot,
    recentDecisions,
    sortingRules: sortingRulesText,
    structuredMetadata,
  };

  // ── INSTRUCTION jobs ──
  if (job.kind === "INSTRUCTION") {
    const instructionContent = buildUserContent({
      step: "instruction",
      filename: "No current upload",
      content: null,
      mimeType: null,
      size: null,
      rootName: driveRoot.name,
      rootId: driveRoot.folderId,
      ocrText: instructionContext || undefined,
      treeSnapshot: ctx.treeSnapshot,
      pendingUploads: ctx.pendingUploads,
    });
    const handled = await runAgentStep(ctx, "instruction", instructionContent, {
      maxIterations: 12,
      maxTokens: 4096,
    });
    if (!handled) {
      await logEvent(jobId, "log", "No tool action taken for instruction job");
    }
    await prisma.job.update({
      where: { id: jobId },
      data: { status: "COMPLETED" },
    });
    await logEvent(jobId, "status", "Status -> COMPLETED", { status: "COMPLETED" });
    await logEvent(jobId, "complete", "Instruction job completed");
    return;
  }

  // ── UPLOAD jobs ──
  if (!job.localPath || !job.originalFilename) {
    await logEvent(jobId, "error", "Missing upload file data");
    await updateStatus(jobId, "FAILED");
    return;
  }

  // ── Tier 2: Rule-match — skip agent if high-confidence sorting rule matches ──
  if (derivedContent && topRules.length > 0) {
    const filename = (job.originalFilename || "").toLowerCase();
    const content = (derivedContent || "").toLowerCase();
    for (const rule of topRules) {
      if (rule.confidence >= 0.8 && rule.hitCount >= 3) {
        const pattern = rule.pattern.toLowerCase();
        if (filename.includes(pattern) || content.includes(pattern)) {
          await logEvent(jobId, "log", `Rule match → ${rule.destination}`);
          try {
            const ensured = await ensureFolderPath(drive, driveRoot.id, driveRoot.folderId, rule.destination);
            await finalizeMove(ctx, ensured.folderId, ensured.path, "Rule match");
            await cleanupLocalFiles(jobId, job.localPath);
            return;
          } catch {
            await logEvent(jobId, "log", "Rule match move failed, falling back to agent");
          }
        }
      }
    }
  }

  const userContent = buildUserContent({
    step: "classify",
    filename: job.originalFilename,
    content: derivedContent,
    mimeType: job.mimeType,
    size: job.size,
    rootName: driveRoot.name,
    rootId: driveRoot.folderId,
    ocrText: ocrText || undefined,
    treeSnapshot: ctx.treeSnapshot,
    structuredMetadata: ctx.structuredMetadata || undefined,
    pendingUploads: ctx.pendingUploads,
  });

  // Attach vision preview if available
  if (previewBase64) {
    userContent.push({
      type: "input_image",
      image_url: `data:image/png;base64,${previewBase64}`,
    });
  }

  const done = await runAgentStep(ctx, "classify", userContent, {
    maxIterations: 5,
    maxTokens: 2048,
  });

  if (done) {
    await cleanupLocalFiles(jobId, job.localPath);
    return;
  }

  // ── Smarter fallback: find most common destination for similar files ──
  const smartFallback = await findSmartFallback(driveRoot.id, job.mimeType);
  const fallbackPath = smartFallback || `/Misc/${formatYear(now)}`;

  await logEvent(jobId, "log", `Agent could not decide. Fallback: ${fallbackPath}`, {
    smart: !!smartFallback,
  });

  const question = await prisma.agentQuestion.create({
    data: {
      jobId,
      title: "Need a destination",
      reasoning: "Agent could not confidently determine a folder. Please choose one.",
      choices: [
        { type: "pickExisting", label: "Pick existing folder" },
        { type: "custom", label: "Custom folder name" },
        { type: "misc", label: `Move to ${fallbackPath}`, path: fallbackPath },
      ],
    },
  });

  await updateStatus(jobId, "AWAITING_CONFIRMATION");
  await logEvent(jobId, "question", "Fallback question created", {
    id: question.id,
    title: question.title,
    reasoning: question.reasoning,
    choices: question.choices,
  });

  const { answer, status } = await waitForAnswer(
    question.id,
    TIMEOUT_MINUTES * 60 * 1000,
    { type: "misc", path: fallbackPath }
  );

  if (status === "AUTO_RESOLVED") {
    await logEvent(jobId, "log", `Auto-resolved to ${fallbackPath}`, { path: fallbackPath });
  }

  let destinationPath = fallbackPath;
  let destinationFolderId: string | null = null;

  if (answer.type === "pickExisting" && answer.folderId) {
    destinationFolderId = answer.folderId;
  } else if (answer.type === "custom" && answer.value) {
    destinationPath = `/${answer.value}`;
  } else if (answer.path) {
    destinationPath = answer.path;
  }

  if (destinationFolderId) {
    const valid = await findFolderById(driveRoot.id, destinationFolderId);
    if (!valid) {
      destinationFolderId = null;
    }
  }

  if (!destinationFolderId) {
    const ensured = await ensureFolderPath(drive, driveRoot.id, driveRoot.folderId, destinationPath);
    destinationFolderId = ensured.folderId;
    destinationPath = ensured.path;
  }

  const mimeType = job.mimeType || (mime.lookup(job.localPath) as string | false) || undefined;
  const driveFileId = await uploadFileToDrive(
    drive,
    job.localPath,
    mimeType || undefined,
    job.originalFilename,
    destinationFolderId
  );

  await prisma.job.update({
    where: { id: jobId },
    data: {
      status: "COMPLETED",
      destFolderId: destinationFolderId,
      destPath: destinationPath,
      driveFileId,
    },
  });

  await logEvent(jobId, "status", "Status -> COMPLETED", { status: "COMPLETED" });
  await logEvent(jobId, "complete", "Job completed", {
    destPath: destinationPath,
    destFolderId: destinationFolderId,
    driveFileId,
  });

  // Learn from this decision
  await upsertSortingRule(
    driveRoot.id,
    job.originalFilename || "",
    job.mimeType,
    derivedContent,
    destinationPath
  );

  await cleanupLocalFiles(jobId, job.localPath);
}

const worker = new Worker(
  "drive-jobs",
  async (job) => {
    try {
      await processJob(job.data.jobId);
    } catch (error) {
      const jobId = job.data.jobId;
      const message = error instanceof Error ? error.message : "Unknown error";
      await logEvent(jobId, "error", message);
      await updateStatus(jobId, "FAILED");
      await prisma.job.update({
        where: { id: jobId },
        data: { error: message },
      });
    }
  },
  { connection: queueConnection, concurrency: 2 }
);

// Promise that resolves once the first folder-cache sync completes.
// The quick-match worker awaits this so it never runs against an empty cache.
let resolveInitialSync: () => void;
const initialSyncDone = new Promise<void>((r) => { resolveInitialSync = r; });

worker.on("ready", () => {
  console.log("Worker ready");

  // Start background sync loop
  const sync = async () => {
    try {
      const userId = 1;
      const root = await prisma.driveRoot.findUnique({ where: { userId } });
      if (root) {
        // We use a shorter timeout for getDriveClient context if needed, but here standard is fine
        const drive = await getDriveClient(userId);
        await refreshFolderCache(drive, root.id, root.folderId);
      }
    } catch (e) {
      // ignore transient errors
    }
  };

  // Run once on startup, then signal quick-match worker it's safe to proceed
  sync().finally(() => {
    resolveInitialSync();
  });

  // Run every 15 seconds
  setInterval(sync, 15000);
});

worker.on("failed", (job, err) => {
  console.error("Job failed", job?.id, err);
});

/* ─── quick-match worker (high concurrency, read-only classify) ─── */

const quickMatchWorker = new Worker(
  "quick-match",
  async (bullJob) => {
    // Wait for the initial folder-cache sync so we never classify against an empty cache
    console.log("[quick-match] Waiting for initial sync…");
    await initialSyncDone;

    const jobId = bullJob.data.jobId;
    console.log(`[quick-match] Processing ${jobId}`);
    try {
      const matched = await tryQuickMatch(jobId);
      console.log(`[quick-match] ${jobId} matched=${matched}`);
      if (!matched) {
        // No quick match — forward to full agent queue
        await driveQueue.add("sort", { jobId });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Quick match error";
      console.error(`[quick-match] ${jobId} error: ${msg}`);
      await logEvent(jobId, "log", `Quick match failed: ${msg}`);
      await driveQueue.add("sort", { jobId });
    }
  },
  { connection: queueConnection, concurrency: 10 }
);

quickMatchWorker.on("ready", () => console.log("Quick-match worker ready"));
quickMatchWorker.on("failed", (job, err) => {
  console.error("Quick-match job failed", job?.id, err);
});
