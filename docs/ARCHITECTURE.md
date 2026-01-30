# Drive Sort Agent — Full Architecture & Behavior Documentation

This document is a deep, implementation‑level reference for how the Drive Sort Agent works. It is intended for developers and other agents who need to understand the full system behavior, the data model, the runtime flows, and the constraints that shape the pipeline.

---

## 1) System Overview

Drive Sort Agent is a proof‑of‑concept system that connects to a user’s Google Drive, accepts file uploads, and uses an agentic pipeline to decide where files should live under a **single, user‑selected root folder**. It runs locally via a Next.js web app (UI + API routes) and a BullMQ worker (pipeline + Google Drive actions), backed by Postgres (Prisma) and Redis.

Key goals:

- **Agentic sorting** with multiple steps (name → text extraction → image model → ask user).
- **Root folder safety**: the agent can only move or delete within the configured root.
- **Persistent file “content”** for context: every file under root has a cached content string.
- **Batch processing**: multiple uploads can be sorted together when appropriate.
- **Live UI updates** via SSE.

---

## 2) Repo Layout

```
/drive-sort-agent
  /apps/web              Next.js 14 App Router UI + API routes
  /apps/worker           BullMQ worker that runs the sorting pipeline
  /packages/shared       Shared types, Prisma, queue, Google Drive client
  /prisma                Schema + migrations + seed
  docker-compose.yml     Postgres + Redis
  .env.example           Env template
  package.json           Workspace scripts
```

---

## 3) High‑Level Runtime Components

### Web App (`apps/web`)
- Renders the UI (drag/drop zone, status pill, agent note field, question pop‑up).
- Exposes API routes for:
  - Google OAuth flow
  - Uploads
  - Root folder setup
  - Folder listing for selection
  - Job SSE stream
  - Instruction/command submission
  - Question responses

### Worker (`apps/worker`)
- Consumes the BullMQ queue and runs the agentic pipeline.
- Maintains the folder cache for the configured root.
- Computes and persists “content” per file.
- Executes Google Drive operations (create/move/delete).
- Writes job events to Postgres for SSE.

### Shared Package (`packages/shared`)
- Prisma client
- Queue + Redis connection
- Google Drive OAuth / client helper
- Common utilities and types

---

## 4) Data Model (Prisma)

### Core Models

**User**
- Single user PoC.
- `GoogleToken` and `DriveRoot` are 1:1.

**GoogleToken**
- Stores refresh token + optional access token metadata.
- Refresh token is encrypted.

**DriveRoot**
- Defines the root folder the agent is allowed to manage.
- Stores optional workspace name + description.

**FolderCache**
- Cached folder tree under the root.
- `driveRootId + folderId` is unique.
- Includes full `path` (e.g., `/Finance/Invoices/2026-01`).

**DriveFileCache** (persistent file content + metadata)
- Tracks files under the root with:
  - `fileId`, `folderId`, `path`, `name`
  - `content`: human‑readable summary/description used by the agent
  - `mimeType`, `size`
- `driveRootId + fileId` unique.

**Job**
- Represents both uploads and instruction/command jobs.
- `kind`: `UPLOAD` or `INSTRUCTION`.
- Tracks `status`, local file path, result folder, errors.
- Stores `content` (derived) for the upload.

**JobEvent**
- Append‑only job log used by SSE.
- Types: `log`, `status`, `question`, `complete`, `error`.

**AgentQuestion**
- Prompt/response for user clarification.
- Supports optional auto‑resolve after timeout.

**AgentInstruction**
- User‑submitted instructions/commands, applied on next job.

---

## 5) Environment Variables

Required:
- `DATABASE_URL`
- `REDIS_URL`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI`
- `ENCRYPTION_KEY` (for refresh token storage)

Optional:
- `OPENAI_API_KEY`
- `OPENAI_MODEL`
- `OPENAI_BASE_URL`
- `TIMEOUT_MINUTES` (default 3)
- `BATCH_LIMIT` (default 10)

---

## 6) Web UI Architecture

### Layout
- **Drop zone**: large centered upload area, supports multiple files.
- **Status pill**: one‑line progress indicator with icon:
  - `●` working, `✓` completed, `!` error.
- **Agent note**: minimal input (no title), used to submit commands.
- **Question pop‑up**: only appears when an agent question is pending.
- **Corner root display**: shows Drive + root folder.

### Job Status Aggregation
If multiple jobs are active:
- UI listens to all job SSE streams simultaneously.
- Status line shows aggregate progress: `Processing X/Y`, or `Finished X/Y (N failed)`.

---

## 7) API Routes (Web App)

### `POST /api/auth/google/start`
Redirects to Google OAuth consent.

### `GET /api/auth/google/callback`
Stores refresh token and marks user connected.

### `POST /api/root`
Stores the Drive root folder (ID + optional name/description).

### `GET /api/state`
Returns `connected` and `root` state for UI.

### `GET /api/drive/folders`
Lists Drive folders for selection (recent/all/search).

### `POST /api/upload`
Accepts **one or many files**:
- Saves to `/uploads`.
- Creates a Job row for each file.
- Enqueues each job.
- Returns `{ jobIds, count }`.

### `GET /api/jobs/:id/stream`
SSE stream for a single job:
- Polls `JobEvent` every second.
- Emits events as `event: type`.

### `POST /api/questions/:id/answer`
Writes answer to AgentQuestion.

### `POST /api/instructions`
Creates an INSTRUCTION job and enqueues immediately.

---

## 8) Worker Architecture

### Queue
BullMQ queue name: `drive-jobs`.
Worker concurrency: 2.

### Job Lifecycle
- `PENDING` → `PROCESSING` → `COMPLETED` or `FAILED`.
- `AWAITING_CONFIRMATION` if user input is required.

### Root Folder Safety
- Every folder/file operation validates against `FolderCache`.
- Anything outside the root is rejected.
- System prompt reinforces: do not operate outside root.
- Deletion always requires explicit user confirmation.

---

## 9) Folder Cache & File Cache

### Folder Cache (`refreshFolderCache`)
The worker refreshes the folder tree under the root before each job. It:
- Deletes existing cache for the root.
- Upserts the root record.
- Traverses folders depth‑first using Drive `files.list`.
- Uses **upsert** to avoid unique collisions.
- Uses a **per‑root lock** to avoid concurrent refresh races.

### File Cache (`DriveFileCache`)
Files are indexed when:
- The folder cache is refreshed (listing files per folder).
- An upload completes and the file is moved to Drive.
- A drive file is moved within root.

The cache stores:
- `fileId`, `folderId`, `name`, `path`
- `content` (persistent, human‑readable)
- `mimeType`, `size`

This lets the agent reason about existing files without re‑scanning.

---

## 10) Agent Pipeline (UPLOAD jobs)

The pipeline is designed for **maximum autonomy** — the agent should resolve destinations without user interaction in the vast majority of cases. User interaction (`ask_user`) is a last resort.

### Step 0: Full Content Extraction (Single Pass)
All content extraction happens upfront before any agent call:
1. If PDF: extract **full text** via `pdf-parse`. If empty, render page 1 + OCR.
2. If image: OCR directly.
3. If still no content and file is PDF/image: generate **pixelated preview** + use vision model for a short description.
4. Fallback: use original filename.
5. Persist `job.content` and later store into `DriveFileCache`.

### Step 1: Single Agent Call (Collapsed Pipeline)
A single agent call receives **all available context** at once:
- Filename, derived content, MIME type, size
- OCR/extracted text (if available)
- Pixelated vision preview (if available)
- Full drive tree snapshot
- Pending uploads (for batching)
- **Recent sorting decisions** (last 15 completed uploads with destinations)

The agent uses this context to autonomously decide the destination.
- Up to **5 iterations** of tool calls per agent step.
- Agent should act if 60%+ confident (per system prompt).
- `move_current_file` or `move_pending_uploads` to finalize.

### Step 2: Smart Fallback
If the agent cannot decide:
- **Smart fallback** queries recent completed jobs with similar MIME types and picks the most common destination.
- Only falls back to `/Misc/{year}` if no historical pattern exists.
- Creates an `ask_user` question with timeout auto‑resolve to the smart fallback path.

### Local File Cleanup
After successful processing, local upload files and preview images are automatically deleted.

---

## 11) Agent Pipeline (INSTRUCTION jobs)

Instruction jobs are triggered by the "Agent Note" input.

Behavior:
- Runs an agent step with the latest tree snapshot, pending instructions, and recent decisions.
- Up to **12 iterations** of tool calls (higher limit for complex reorganization).
- **4096 max output tokens** (higher budget for multi‑step operations).
- The agent can move existing files or folders, create folders, rename files, batch move, etc.
- It should avoid user questions unless strictly necessary.
- Deletes require confirmation.

---

## 12) Agent Prompt & Tools

System rules emphasize **autonomy first**:
- **Act autonomously** — prefer acting over asking. If 60%+ confident, just move the file.
- **Use recent decisions** for consistency with past behavior.
- **Operate only under the root folder.**
- **Batch operations** when possible (uploads, moves, deletions, folder creation).
- **NEVER ask the user** unless truly necessary.

### Toolbelt

Folders:
- `list_folders({ prefix?, limit? })` — list cached folders
- `search_folders({ query, limit? })` — search folders by substring
- `add_folder({ path })` — create a single folder path
- `create_folder_structure({ paths[] })` — create multiple folders at once

Moves:
- `move_current_file({ destPath?, destFolderId?, rationale? })` — move uploaded file
- `move_pending_uploads({ jobIds?, destPath?, destFolderId?, rationale? })` — batch move uploads
- `move_drive_file({ fileId, destPath?, destFolderId?, rationale? })` — move existing file
- `move_folder({ folderId?, path?, destPath?, destFolderId?, rationale? })` — move existing folder
- `batch_move_files({ fileIds[], destPath?, destFolderId?, rationale? })` — move multiple existing files at once

Inspection:
- `list_files({ folderId?, path?, limit? })` — list files in a folder with content summaries
- `read_file_content({ fileId })` — read cached content for a specific file

Modification:
- `rename_file({ fileId, newName })` — rename an existing file

Questions:
- `ask_user({ title, reasoning, choices, fallbackPath? })` — last resort user interaction

Deletion (batch‑capable):
- `delete_file({ fileId?, fileIds?, name? })` — requires user confirmation
- `delete_folder({ folderId?, folderIds?, path?, paths? })` — requires user confirmation

---

## 13) SSE Event Model

SSE stream is per job:
- `log`: informational messages
- `status`: job state changes
- `question`: UI popup
- `complete`: final destination
- `error`: exceptions

The UI can open multiple SSE streams for multi‑file uploads.

---

## 14) Upload Storage

Local files are stored in:
- `/uploads` (originals)
- `/uploads/previews` (pixelated previews or PDF page images)

No external object storage is used.

---

## 15) OCR & PDF Processing

### OCR
- `tesseract.js` used for images.
- PDF OCR: render page 1 with `pdfjs-dist` + `@napi-rs/canvas`, then OCR.

### Text Extraction
- PDFs are parsed using `pdf-parse`.
- For PDFs, **text extraction is preferred** over image OCR.

---

## 16) Vision Model Usage

Vision is invoked only when:
- The name and text extraction provide no confident content, or
- The agent explicitly chooses to call for extra context.

Vision input is pixelated to reduce sensitivity.

If no OpenAI key is provided, the system falls back to deterministic heuristics.

---

## 17) Batch Behavior

### Upload batching
- UI accepts multiple files.
- The worker can batch move multiple pending uploads using `move_pending_uploads`.
- Batch limit is capped by `BATCH_LIMIT`.

### Deletion batching
- `delete_file` and `delete_folder` accept arrays.
- A single confirmation covers the entire batch.

---

## 18) Manual Safeguards

1. **Root validation** for all folder/file operations.
2. **No deletions without confirmation**.
3. **Outside‑root actions are refused** (prompt + tool validation).
4. **Folder cache** enforces ID/path resolution.

---

## 19) Common Failure Modes & Fixes

**Access Denied (403)**
- Ensure Drive API enabled in Google Cloud console.

**Missing folder cache / “not under root”**
- Confirm root folder ID is correct.
- Check Drive permissions for that folder.

**Prisma errors (unknown fields)**
- Run `pnpm db:migrate` after schema changes.

**Batch stuck at 1/N**
- Usually another job failed. Check logs; failures are now counted.

---

## 20) Local Dev Workflow

```
docker-compose up -d
pnpm i
pnpm db:migrate
pnpm db:seed
pnpm dev:all
```

---

## 21) Migration Notes

When new models are added (e.g., `DriveFileCache` or `Job.content`):
- Run `pnpm db:migrate`
- Restart worker and web

---

## 22) Troubleshooting Checklist

1. Verify `.env` has Google + DB + Redis.
2. Check Google OAuth app is “Testing” with your email added.
3. Confirm Drive API is enabled.
4. Confirm root folder is shared with authenticated user.
5. Confirm Redis/Postgres running.

---

## 23) Security & Privacy

- No data is uploaded to external storage besides Google Drive itself.
- Local file content is persisted in Postgres as a short summary.
- Image previews are downscaled before being used for vision.
- Refresh token is encrypted at rest.

---

## 24) Future Extensions (optional)

- Full Drive file content scanning with “scan file” tool.
- Human override views for cached content.
- Batch renaming and structured cleanup.
- Multi‑workspace support.

---

## 25) Glossary

**Root folder** — the Drive folder the agent is allowed to manage.

**Folder cache** — DB table containing all folders under root.

**File cache** — DB table containing all files under root + persistent content.

**Agent question** — optional user clarification with timeout auto‑resolve.

**Instruction job** — a direct user command to the agent, not tied to a new upload.

---

End of document.
